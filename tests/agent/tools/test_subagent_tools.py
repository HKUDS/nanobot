import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import TranscriptInput
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.execution import execute_tool_calls
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.shell import ExecToolConfig
from nanobot.agent.tools.subagent import SubagentTool
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import AgentDefaults, ToolsConfig
from nanobot.providers.base import GenerationSettings, ToolCallRequest
from nanobot.session.manager import Session
from nanobot.utils.llm_runtime import LLMRuntime


def _provider(model: str = "test-model") -> MagicMock:
    provider = MagicMock()
    provider.provider_name = "test"
    provider.get_default_model.return_value = model
    provider.generation = GenerationSettings(temperature=0.1, max_tokens=4096)
    provider.aclose = AsyncMock()
    return provider


def _runtime(provider: MagicMock, model: str = "test-model") -> LLMRuntime:
    provider.generation = GenerationSettings(temperature=0.1, max_tokens=4096)
    return LLMRuntime.capture(provider, model, context_window_tokens=128_000)


def _done_result(content: str = "done") -> AgentRunResult:
    return AgentRunResult(
        messages=[],
        stop_reason="done",
        final_content=content,
        error=None,
        tool_events=[],
    )


def _task_text(spec) -> str:
    if spec.transcript_input is not None and spec.transcript_input.current_message is not None:
        return spec.transcript_input.current_message
    return spec.initial_messages[-1]["content"]


@pytest.mark.asyncio
async def test_subagent_defaults_and_spawn_configuration(tmp_path):
    # 1. Default concurrency and iteration limits match AgentDefaults.
    defaults_dir = tmp_path / "defaults"
    defaults_dir.mkdir()
    default_loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=defaults_dir, model="test-model")
    try:
        default_mgr = default_loop.subagents
        assert AgentDefaults().max_concurrent_subagents == 4
        assert default_mgr.max_concurrent_subagents == AgentDefaults().max_concurrent_subagents
        assert default_mgr.settings_store.current.max_tool_iterations == AgentDefaults().max_tool_iterations
    finally:
        await default_loop.aclose()

    # 2. Exec tool receives configured allowed_env_keys.
    env_dir = tmp_path / "allowed_env"
    env_dir.mkdir()
    provider = _provider()
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=env_dir, model="test-model",
        tools_config=ToolsConfig(exec=ExecToolConfig(allowed_env_keys=["GOPATH", "JAVA_HOME"])),
    )
    try:
        mgr = loop.subagents
        mgr._announce_result = AsyncMock()
        loop.runner.run = AsyncMock(return_value=_done_result())
        await mgr.spawn(
            task="do task", label="label", origin_channel="test", origin_chat_id="c1",
            runtime=_runtime(provider),
        )
        await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)
        loop.runner.run.assert_awaited_once()
        exec_tool = loop.runner.run.await_args.args[0].tools.get("exec")
        assert exec_tool is not None
        assert exec_tool.allowed_env_keys == ["GOPATH", "JAVA_HOME"]
        assert [s.state for s in mgr.statuses_for_session("test:c1").values()] == ["done"]
    finally:
        await loop.aclose()

    # 3. Configured max_iterations is forwarded to run spec.
    iter_dir = tmp_path / "max_iterations"
    iter_dir.mkdir()
    provider = _provider()
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=iter_dir, model="test-model", max_tool_iterations=37,
    )
    try:
        mgr = loop.subagents
        mgr._announce_result = AsyncMock()
        loop.runner.run = AsyncMock(return_value=_done_result())
        await mgr.spawn(
            task="do task", label="label", origin_channel="test", origin_chat_id="c1",
            runtime=_runtime(provider),
        )
        await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)
        loop.runner.run.assert_awaited_once()
        assert loop.runner.run.await_args.args[0].max_iterations == 37
        assert [s.state for s in mgr.statuses_for_session("test:c1").values()] == ["done"]
    finally:
        await loop.aclose()

    # 4. Spawn forwards temperature override on a cloned runtime without mutating parent.
    temp_dir = tmp_path / "temperature"
    temp_dir.mkdir()
    provider = _provider()
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=temp_dir, model="test-model")
    try:
        mgr = loop.subagents
        mgr._announce_result = AsyncMock()
        parent_runtime = _runtime(provider)
        seen = {}

        async def capture_temp(spec):
            seen["temperature"] = spec.runtime.generation.temperature
            seen["runtime"] = spec.runtime
            return _done_result()

        loop.runner.run = AsyncMock(side_effect=capture_temp)
        await mgr.spawn(task="do task", runtime=parent_runtime, temperature=0.9)
        await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)
        assert seen["temperature"] == 0.9
        assert seen["runtime"] is not parent_runtime
        assert parent_runtime.generation.temperature == 0.1
    finally:
        await loop.aclose()

    # 5. Checkpoint callback updates status and preserves omitted fields.
    ckpt_dir = tmp_path / "checkpoints"
    ckpt_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=ckpt_dir, model="test-model")
    try:
        mgr = loop.subagents
        mgr._announce_result = AsyncMock()
        snapshots = []

        async def emit_checkpoints(spec):
            for payload in [
                {"phase": "awaiting_tools", "iteration": 2},
                {"phase": "tools_completed", "iteration": 3},
                {"iteration": 4},
                {"phase": "final_response"},
            ]:
                await spec.checkpoint_callback(payload)
                snapshots.extend(mgr.statuses_for_session("test:c1").values())
            return _done_result()

        loop.runner.run = AsyncMock(side_effect=emit_checkpoints)
        await mgr.spawn(task="do task", session_key="test:c1", runtime=_runtime(_provider()))
        await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)
        assert [(s.state, s.phase, s.iteration) for s in snapshots] == [
            ("running", "awaiting_tools", 2),
            ("running", "tools_completed", 3),
            ("running", "tools_completed", 4),
            ("running", "final_response", 4),
        ]
        assert [s.state for s in mgr.statuses_for_session("test:c1").values()] == ["done"]
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_subagent_inline_execution_errors_and_cancellation(tmp_path):
    # 1. run_inline returns result directly without announcing to the bus.
    ok_dir = tmp_path / "inline_ok"
    ok_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=ok_dir, model="test-model")
    try:
        manager = loop.subagents
        loop.runner.run = AsyncMock(return_value=_done_result("review result"))
        manager._announce_result = AsyncMock()
        result = await manager.run_inline(
            task="review this", session_key="test:c1", runtime=_runtime(_provider()),
        )
        assert result == "review result"
        manager._announce_result.assert_not_awaited()
        assert manager._running_tasks == {}
        assert [s.state for s in manager.statuses_for_session("test:c1").values()] == ["done"]
    finally:
        await loop.aclose()

    # 2. run_inline returns structured tool error when runner stops with error.
    err_dir = tmp_path / "inline_err"
    err_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=err_dir, model="test-model")
    try:
        manager = loop.subagents
        loop.runner.run = AsyncMock(return_value=AgentRunResult(
            messages=[], stop_reason="error", final_content=None, error="subagent failed", tool_events=[],
        ))
        result = await manager.run_inline(
            task="review this", session_key="test:c1", runtime=_runtime(_provider()),
        )
        assert result == "subagent failed"
        assert is_tool_error_result(result)
        assert manager._running_tasks == {}
        assert [s.state for s in manager.statuses_for_session("test:c1").values()] == ["error"]
    finally:
        await loop.aclose()

    # 3. SubagentTool(wait=True) awaits run_inline instead of background spawn.
    class FakeManager:
        max_concurrent_subagents = 1

        def __init__(self):
            self.inline = AsyncMock(return_value="review result")
            self.spawn = AsyncMock(return_value="started")

        def get_running_count(self):
            return 0

        async def run_inline(self, **kwargs):
            return await self.inline(**kwargs)

    fake_mgr = FakeManager()
    tool = SubagentTool(fake_mgr)
    with request_context(RequestContext(
        channel="test", chat_id="c1", session_key="test:c1", runtime=_runtime(_provider()),
    )):
        tool_result = await tool.execute(action="create", task="review this", wait=True)
    assert tool_result == "review result"
    fake_mgr.inline.assert_awaited_once()
    fake_mgr.spawn.assert_not_awaited()

    # 4. cancel_by_session cancels an active inline subagent and reports structured error.
    cancel_dir = tmp_path / "inline_cancel"
    cancel_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=cancel_dir, model="test-model")
    try:
        manager = loop.subagents
        entered = asyncio.Event()

        async def hang_run(_spec):
            entered.set()
            await asyncio.Event().wait()

        loop.runner.run = AsyncMock(side_effect=hang_run)
        inline = asyncio.create_task(manager.run_inline(
            task="wait", session_key="test:c1", runtime=_runtime(_provider()),
        ))
        await asyncio.wait_for(entered.wait(), timeout=1.0)
        assert await manager.cancel_by_session("test:c1") == 1
        cancelled_result = await inline
        assert is_tool_error_result(cancelled_result)
        assert cancelled_result == "Task cancelled."
        assert manager._running_tasks == {}
        assert [s.state for s in manager.statuses_for_session("test:c1").values()] == ["cancelled"]
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_subagent_concurrency_capacity_queuing(tmp_path):
    # 1. Background spawn queues when concurrency capacity is full.
    bg_dir = tmp_path / "background"
    bg_dir.mkdir()
    provider = _provider()
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=bg_dir, model="test-model",
        max_concurrent_subagents=1,
    )
    try:
        mgr = loop.subagents
        mgr._announce_result = AsyncMock()
        first_entered, second_entered = asyncio.Event(), asyncio.Event()
        release_first, release_second = asyncio.Event(), asyncio.Event()

        async def fake_bg_run(spec):
            if _task_text(spec) == "first task":
                first_entered.set()
                await release_first.wait()
            else:
                second_entered.set()
                await release_second.wait()
            return _done_result()

        loop.runner.run = AsyncMock(side_effect=fake_bg_run)
        tool = SubagentTool(mgr)
        with request_context(RequestContext(
            channel="test", chat_id="c1", session_key="test:c1", runtime=_runtime(provider),
        )):
            first_result = await tool.execute(action="create", task="first task")
            assert "started" in first_result
            assert first_result.endswith("Don't duplicate its work.")
            await asyncio.wait_for(first_entered.wait(), timeout=1.0)

            second_result = await tool.execute(action="create", task="second task")
            assert "started" in second_result
            assert second_result.endswith("Don't duplicate its work.")
            tasks = list(mgr._running_tasks.values())
            await asyncio.sleep(0)
            assert not second_entered.is_set()
            phases = {status.task_description: status.phase for status in mgr.runtime_statuses().values()}
            assert phases == {"first task": "initializing", "second task": "queued"}

        release_first.set()
        await asyncio.wait_for(second_entered.wait(), timeout=1.0)
        release_second.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.sleep(0)
        assert mgr._running_tasks == {}
    finally:
        await loop.aclose()

    # 2. Inline spawn (wait=True) also waits for concurrency capacity.
    inline_dir = tmp_path / "inline"
    inline_dir.mkdir()
    loop = make_agent_loop(
        bus=MessageBus(), provider=_provider(), workspace=inline_dir, model="test-model",
        max_concurrent_subagents=1,
    )
    try:
        manager = loop.subagents
        first_entered, second_entered = asyncio.Event(), asyncio.Event()
        release_first, release_second = asyncio.Event(), asyncio.Event()

        async def fake_inline_run(spec):
            if _task_text(spec) == "first":
                first_entered.set()
                await release_first.wait()
            else:
                second_entered.set()
                await release_second.wait()
            return _done_result()

        loop.runner.run = AsyncMock(side_effect=fake_inline_run)
        tool = SubagentTool(manager)
        with request_context(RequestContext(
            channel="test", chat_id="c1", session_key="test:c1", runtime=_runtime(_provider()),
        )):
            first = asyncio.create_task(tool.execute(action="create", task="first", wait=True))
            await asyncio.wait_for(first_entered.wait(), timeout=1.0)

            second = asyncio.create_task(tool.execute(action="create", task="second", wait=True))
            for _ in range(50):
                if manager.get_running_count() == 2:
                    break
                await asyncio.sleep(0.01)

            assert not second.done()
            assert not second_entered.is_set()
            assert manager.get_running_count() == 2
            release_first.set()
            assert await first == "done"
            await asyncio.wait_for(second_entered.wait(), timeout=1.0)
            release_second.set()
            assert await second == "done"

        assert manager.get_running_count() == 0
        assert [s.state for s in manager.statuses_for_session("test:c1").values()] == ["done", "done"]
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_runner_executes_inline_spawn_batch_concurrently(tmp_path):
    loop = make_agent_loop(
        bus=MessageBus(), provider=_provider(), workspace=tmp_path, model="test-model",
        max_concurrent_subagents=2,
    )
    try:
        manager = loop.subagents
        both_entered = asyncio.Event()
        release = asyncio.Event()
        entered: list[str] = []

        async def fake_run(spec):
            text = _task_text(spec)
            entered.append(text)
            if len(entered) == 2:
                both_entered.set()
            await release.wait()
            return _done_result(text)

        loop.runner.run = AsyncMock(side_effect=fake_run)
        tools = ToolRegistry()
        tools.register(SubagentTool(manager))
        calls = [
            ToolCallRequest(
                id="create-1", name="subagent",
                arguments={"action": "create", "task": "first", "wait": True},
            ),
            ToolCallRequest(
                id="create-2", name="subagent",
                arguments={"action": "create", "task": "second", "wait": True},
            ),
        ]

        settled = []
        with request_context(RequestContext(
            channel="test", chat_id="c1", session_key="test:c1", runtime=_runtime(_provider()),
        )):
            execution = asyncio.create_task(execute_tool_calls(
                tools, calls, concurrent=True, external_lookup_counts={}, workspace_violation_counts={},
                hook=AgentHook(), context=AgentHookContext(iteration=0, messages=[], session_key="test:c1"),
                on_settled=AsyncMock(side_effect=settled.extend),
            ))
            await asyncio.wait_for(both_entered.wait(), timeout=1.0)
            release.set()
            await execution

        assert set(entered) == {"first", "second"}
        assert [completed.result for completed in settled] == ["first", "second"]
        assert [completed.event["status"] for completed in settled] == ["ok", "ok"]
        assert manager._running_tasks == {}
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_main_run_keeps_settings_captured_before_prompt_preparation(loop_factory):
    loop = loop_factory()
    admitted = loop.settings_store.current
    prepare = loop.runner.prepare_prompt

    async def prepare_with_changed_limit(*args, **kwargs):
        loop.settings_store.update(max_tool_iterations=55)
        return await prepare(*args, **kwargs)

    loop.runner.prepare_prompt = prepare_with_changed_limit
    loop.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="done"))
    try:
        for _ in range(2):
            await loop._run_agent_loop(
                TranscriptInput(history=[], current_message=None), runtime=loop.llm_runtime(),
            )
        limits = [call.args[0].max_iterations for call in loop.runner.run.await_args_list]
        assert limits == [admitted.max_tool_iterations, 55]
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_pending_and_terminal_drain_behavior(tmp_path):
    def _empty_result() -> AgentRunResult:
        return AgentRunResult(
            messages=[], stop_reason="done", final_content="done", error=None, tool_events=[],
            had_injections=False, tools_used=[], provider_state=None,
        )

    # 1. Pending and terminal drain do not block when no subagents are running.
    no_sub_dir = tmp_path / "no_subagents"
    no_sub_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=no_sub_dir, model="test-model")
    try:
        injection_callback = None
        terminal_injection_callback = None

        async def capture_callbacks(spec):
            nonlocal injection_callback, terminal_injection_callback
            injection_callback = spec.injection_callback
            terminal_injection_callback = spec.terminal_injection_callback
            return _empty_result()

        loop.runner.run = AsyncMock(side_effect=capture_callbacks)
        runtime = loop.llm_runtime()
        await loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "test"}], current_message=None),
            runtime=runtime, session=None,
            request_context=RequestContext(channel="test", chat_id="c1", runtime=runtime),
            pending_queue=asyncio.Queue(),
        )
        assert injection_callback is not None
        assert terminal_injection_callback is not None
        assert await asyncio.wait_for(injection_callback(), timeout=1.0) == []
        assert await asyncio.wait_for(terminal_injection_callback(), timeout=1.0) == []
    finally:
        await loop.aclose()

    # 2. Terminal drain returns empty list on wait timeout while a subagent is still running.
    timeout_dir = tmp_path / "drain_timeout"
    timeout_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=timeout_dir, model="test-model")
    try:
        session = Session(key="test:drain-timeout")
        terminal_injection_callback = None

        async def capture_or_hang(spec):
            nonlocal terminal_injection_callback
            if spec.session_key and spec.session_key.startswith("subagent:"):
                await asyncio.Event().wait()
            terminal_injection_callback = spec.terminal_injection_callback
            return _empty_result()

        loop.runner.run = AsyncMock(side_effect=capture_or_hang)
        await loop.subagents.spawn("pending", runtime=loop.llm_runtime(), session_key=session.key)
        runtime = loop.llm_runtime()
        await loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "test"}], current_message=None),
            runtime=runtime, session=session,
            request_context=RequestContext(channel="test", chat_id="c1", session_key=session.key, runtime=runtime),
            pending_queue=asyncio.Queue(),
        )
        assert terminal_injection_callback is not None

        async def _timeout(awaitable, timeout):
            awaitable.close()
            raise asyncio.TimeoutError

        with patch("nanobot.agent.pending_inputs.asyncio.wait_for", side_effect=_timeout):
            assert await terminal_injection_callback() == []
    finally:
        await loop.aclose()

    # 3. Repeated terminal drains share one cumulative timeout budget.
    budget_dir = tmp_path / "drain_budget"
    budget_dir.mkdir()
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=budget_dir, model="test-model")
    try:
        pending_queue: asyncio.Queue[InboundMessage] = asyncio.Queue()
        session = Session(key="test:shared-deadline")
        terminal_injection_callback = None
        loop.runner.run = AsyncMock(side_effect=capture_or_hang)
        await loop.subagents.spawn("pending", runtime=loop.llm_runtime(), session_key=session.key)
        await loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "test"}], current_message=None),
            runtime=loop.llm_runtime(), session=session, pending_queue=pending_queue,
        )
        assert terminal_injection_callback is not None

        timeouts: list[float] = []
        clock = MagicMock(side_effect=[10.0, 110.0])

        async def _deliver(awaitable, timeout):
            awaitable.close()
            timeouts.append(timeout)
            return InboundMessage(
                sender_id="subagent", channel="system", chat_id="cli:direct",
                session_key_override=session.key, content="result",
                metadata={"injected_event": "subagent_result"},
            )

        fake_loop = MagicMock(wraps=asyncio.get_running_loop())
        fake_loop.time = clock
        pending_asyncio = SimpleNamespace(**vars(asyncio))
        pending_asyncio.get_running_loop = lambda: fake_loop
        pending_asyncio.wait_for = _deliver
        with patch("nanobot.agent.pending_inputs.asyncio", pending_asyncio):
            for _ in range(2):
                row, = await terminal_injection_callback()
                assert row["injected_event"] == "subagent_result"
        assert timeouts == [300.0, 200.0]
    finally:
        await loop.aclose()
