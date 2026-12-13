import asyncio
import json
import os
import re
import shlex
import subprocess
import sys
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from loguru import logger

from agent.conftest import make_provider
from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.context import RequestContext, current_request_context, request_context
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.shell import ExecTool
from nanobot.agent.tools.subagent import SubagentTool
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnRunStatusChanged
from nanobot.config import Config
from nanobot.nanobot import Nanobot
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.manager import SESSION_CACHE_MAX_SIZE, SessionManager
from nanobot.session.webui_turns import WebuiTurnRoutePolicy
from nanobot.utils.llm_runtime import LLMRuntime


def _make_isolated_loop(workspace, **kwargs):
    provider = kwargs.pop("provider", None) or make_provider()
    provider.aclose = AsyncMock()
    return make_agent_loop(
        bus=MessageBus(),
        workspace=workspace,
        model="test-model",
        context_window_tokens=128_000,
        provider=provider,
        session_ttl_minutes=0,
        **kwargs,
    )


def setup(tmp_path, **kwargs):
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test"
    provider.generation = GenerationSettings()
    provider.aclose = AsyncMock()
    loop = make_agent_loop(
        bus=MessageBus(),
        workspace=tmp_path,
        model="test",
        provider=provider,
        session_ttl_minutes=0,
        **kwargs,
    )
    runtime = LLMRuntime.capture(provider, "test", context_window_tokens=128000)
    ctx = RequestContext("websocket", "route", session_key="owner", runtime=runtime)
    return loop, loop.subagents, provider, ctx


def _task_text(spec) -> str:
    if spec.transcript_input is not None and spec.transcript_input.current_message is not None:
        return spec.transcript_input.current_message
    return spec.initial_messages[-1]["content"]


async def spawn(manager, ctx, text="task"):
    with request_context(ctx):
        result = await SubagentTool(manager).execute(action="create", task=text)
    task_id = re.search(r"id: ([\w-]+)", result).group(1)
    assert str(uuid.UUID(task_id)) == task_id
    return task_id


async def cancel_tool(manager, ctx, task_id):
    with request_context(ctx):
        return await SubagentTool(manager).execute(action="cancel", task_id=task_id)


async def settled(manager):
    await asyncio.gather(*list(manager._running_tasks.values()), return_exceptions=True)
    await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_direct_turn_child_origin_and_ephemeral_delegation(tmp_path):
    # 1. Direct turn waits for child without a background consumer
    c1 = tmp_path / "direct_turn"
    c1.mkdir()
    loop = _make_isolated_loop(c1)
    loop.provider.provider_name = "test"
    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="delegate", name="subagent",
            arguments={"action": "create", "task": "Inspect the configuration"},
        )]),
        LLMResponse(content="Verified child findings"),
        LLMResponse(content="Parent conclusion from the child findings"),
    ])
    try:
        response = await loop.process_direct("Delegate this inspection")
        assert response.content == "Parent conclusion from the child findings"
        parent_followup = loop.provider.chat_stream_with_retry.call_args_list[-1].kwargs["messages"]
        assert any(m.get("role") == "tool" and m.get("content") == "Verified child findings"
                   for m in parent_followup)
        assert loop.bus.inbound_size == 0
        assert loop.subagents.get_running_count() == 0
        assert next(iter(loop.subagents.statuses_for_session("cli:direct").values())).state == "done"
    finally:
        await loop.aclose()

    # 2. Child origin uses the channel turn identity
    c2 = tmp_path / "child_origin"
    c2.mkdir()
    loop2 = _make_isolated_loop(c2)
    loop2.provider.provider_name = "test"
    loop2.turn_delivery_factory.route_policy = WebuiTurnRoutePolicy(loop2.sessions)
    loop2.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="delegate", name="subagent", arguments={"action": "create", "task": "Inspect config"},
        )]),
        LLMResponse(content="Child findings"),
        LLMResponse(content="Parent conclusion"),
    ])
    message = InboundMessage("websocket", "user", "origin-check", "Delegate this inspection",
                             metadata={"webui_turn_id": "visible-parent-turn"})
    try:
        await loop2._process_message(message)
        status = next(iter(loop2.subagents.statuses_for_session(message.session_key).values()))
        assert status.origin_turn_id == "visible-parent-turn"
    finally:
        await loop2.aclose()

    # 3. SDK ephemeral delegation never persists on later flush (existing_parent x streamed)
    for existing_parent in (False, True):
        for streamed in (False, True):
            case_dir = tmp_path / f"ephemeral_{existing_parent}_{streamed}"
            case_dir.mkdir()
            loop3 = _make_isolated_loop(case_dir)
            bot = Nanobot(loop3)
            key = "sdk:ephemeral-delegation"
            parent = loop3.sessions.get_or_create(key)
            if existing_parent:
                parent.add_message("user", "Earlier durable question")
                loop3.sessions.save(parent)
            before = loop3.sessions.read_session_file(key)
            secret = "private-delegation-marker"
            source = loop3.workspace / f"{secret}.txt"
            source.write_text(secret * 1000, encoding="utf-8")
            loop3.settings_store.update(max_tool_result_chars=2048)
            responses = iter([
                LLMResponse(content=None, tool_calls=[ToolCallRequest(
                    id="delegate", name="subagent", arguments={"action": "create", "task": secret},
                )]),
                LLMResponse(content=None, tool_calls=[ToolCallRequest(
                    id="inspect", name="read_file", arguments={"path": str(source)},
                )]),
                LLMResponse(content=f"Child findings: {secret}"),
                LLMResponse(content=f"Parent conclusion: {secret}"),
            ])
            requests = []

            async def respond(**kwargs):
                requests.append(current_request_context())
                return next(responses)

            loop3.provider.provider_name = "test"
            loop3.provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
            logs = []
            sink = logger.add(lambda message: logs.append(message.record["message"]))
            consumer = asyncio.create_task(loop3.run())
            try:
                await asyncio.sleep(0)
                assert loop3._running
                if streamed:
                    stream = await bot.run_streamed(secret, session_key=key, ephemeral=True)
                    result = await stream.wait()
                else:
                    result = await bot.run(secret, session_key=key, ephemeral=True)
                assert result.content == f"Parent conclusion: {secret}"
                assert all(ctx is not None and not ctx.log_content and not ctx.persist_session for ctx in requests)
                assert secret not in "\n".join(logs)
                assert loop3.sessions.read_session_file(key) == before
                assert not list(loop3.sessions.sessions_dir.glob("*.checkpoint.json"))
                assert not (loop3.workspace / ".nanobot" / "tool-results").exists()
                assert loop3.bus.inbound_size == 0

                loop3.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Durable answer"))
                await bot.run("Durable follow-up", session_key=key)
                saved = json.dumps(loop3.sessions.read_session_file(key))
                assert "Durable answer" in saved
                assert ("Earlier durable question" in saved) is existing_parent
                assert secret not in saved
                assert [row["key"] for row in loop3.sessions.list_sessions()] == [key]
            finally:
                loop3.stop()
                try:
                    await asyncio.wait_for(consumer, timeout=30)
                finally:
                    logger.remove(sink)
                    await bot.aclose()


@pytest.mark.asyncio
async def test_default_loop_keeps_slack_thread_for_late_subagent_result(tmp_path, monkeypatch):
    for cache_invalidation in ("handles", "eviction"):
        case_dir = tmp_path / f"slack_{cache_invalidation}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.loop._SUBAGENT_TERMINAL_WAIT_SECONDS", 0.01)
            timeout = 30
            child_started, release_child, parent_idle = (asyncio.Event() for _ in range(3))
            parent_tool_results = []

            class Provider(LLMProvider):
                def __init__(self):
                    super().__init__(provider_name="test")
                    self.parent_calls = 0

                async def chat(self, messages, tools=None, **kwargs):
                    if not any(tool.get("function", {}).get("name") == "subagent" for tool in tools or []):
                        child_started.set()
                        await release_child.wait()
                        return LLMResponse(content="Child findings")
                    self.parent_calls += 1
                    if self.parent_calls == 1:
                        return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                            id="delegate", name="subagent",
                            arguments={"action": "create", "task": "Inspect config", "wait": False},
                        )])
                    if self.parent_calls == 2:
                        parent_tool_results.extend(m["content"] for m in messages if m.get("role") == "tool")
                        return LLMResponse(content="Parent reply")
                    if self.parent_calls == 3:
                        assert all("Child findings" not in str(m.get("content", "")) for m in messages)
                        match = re.search(r"session_key:\s*(\S+)", str(messages[-1]["content"]))
                        assert match is not None
                        return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                            id="pull", name="read_session",
                            arguments={"session_key": match.group(1)},
                        )])
                    payload = json.loads(messages[-1]["content"])
                    assert payload["task_state"] == "done"
                    assert payload["messages"][-1]["content"] == "Child findings"
                    return LLMResponse(content="Late follow-up")

                def get_default_model(self):
                    return "test-model"

            workspace = case_dir / "workspace"
            sessions_root = case_dir / "sessions"
            sessions = SessionManager(workspace, sessions_root=sessions_root)
            config = Config.model_validate({"agents": {"defaults": {
                "workspace": str(workspace), "model": "test-model", "sessionTtlMinutes": 0,
            }}})
            bus = MessageBus()
            loop = AgentLoop.from_config(
                config, bus, context_builder=ContextBuilder(workspace), provider=Provider(),
                session_manager=sessions, tool_registry=ToolRegistry(),
            )
            session_key = "slack:C1:1234.5678"
            slack_route = {"thread_ts": "1234.5678", "channel_type": "channel"}
            thread_metadata = {"slack": {"thread_ts": "1234.5678"}}

            def observe_idle(event):
                if event.context.session_key == session_key and event.status == "idle":
                    parent_idle.set()

            unsubscribe = bus.subscribe(observe_idle, TurnRunStatusChanged)

            async def next_reply(content):
                async with asyncio.timeout(timeout):
                    while True:
                        msg = await bus.consume_outbound()
                        if msg.content == content and msg.event is None:
                            return msg

            consumer = asyncio.create_task(loop.run())
            try:
                await bus.publish_inbound(InboundMessage(
                    channel="slack", sender_id="U1", chat_id="C1", content="Delegate this inspection",
                    metadata={"slack": slack_route}, session_key_override=session_key,
                ))
                initial_reply = await next_reply("Parent reply")
                assert any("Don't duplicate its work." in result for result in parent_tool_results)
                await asyncio.wait_for(child_started.wait(), timeout=timeout)
                await asyncio.wait_for(parent_idle.wait(), timeout=timeout)
                saved = SessionManager(workspace, sessions_root=sessions_root).get_existing(session_key)
                assert saved is not None
                saved_route = saved.metadata["_compaction_route"]
                if cache_invalidation == "handles":
                    await sessions.state.ensure_session_handles()
                else:
                    for i in range(SESSION_CACHE_MAX_SIZE + 1):
                        await sessions.state.get_header(f"telegram:other-{i}")
                release_child.set()
                late_reply = await next_reply("Late follow-up")

                assert (initial_reply.channel, initial_reply.chat_id) == ("slack", "C1")
                assert initial_reply.metadata["slack"] == slack_route
                assert saved_route == {"channel": "slack", "chat_id": "C1", "metadata": thread_metadata}
                assert (late_reply.channel, late_reply.chat_id) == ("slack", "C1")
                assert late_reply.metadata == {**thread_metadata, "response_input_ids": []}
            finally:
                release_child.set()
                loop.stop()
                try:
                    await asyncio.wait_for(consumer, timeout=timeout)
                finally:
                    unsubscribe()


@pytest.mark.asyncio
async def test_owner_isolation_capacity_retention_and_schema(tmp_path):
    # 1. Owner canonical fallback, snapshot immutability, absent context denial, and schema
    c1 = tmp_path / "owner"
    c1.mkdir()
    loop, manager, _, ctx = setup(c1)
    loop.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="private"))
    try:
        task_id = await spawn(manager, ctx)
        snapshot = manager.statuses_for_session("owner")[task_id]
        snapshot.state = "cancelled"
        snapshot.owner = "other"
        current = manager.runtime_statuses()[task_id]
        assert current.state == "queued"
        assert current.owner == "owner"
        await settled(manager)
        terminal = await manager.cancel(task_id, "owner")
        terminal.result = "tampered"
        current = manager.statuses_for_session("owner")[task_id]
        assert current.result == "private"
        denied = await SubagentTool(manager).execute("cancel", task_id)
        assert is_tool_error_result(denied)
        for stranger in [RequestContext("websocket", "route", session_key="other"),
                         RequestContext("websocket", "route"), RequestContext("", "")]:
            assert await cancel_tool(manager, stranger, task_id) == denied
        assert await cancel_tool(manager, ctx, "missing") == denied
        same_owner = RequestContext("cli", "different", session_key="owner")
        assert json.loads(await cancel_tool(manager, same_owner, task_id))["result"] == "private"
        fallback = RequestContext("cli", "fallback", runtime=ctx.runtime)
        fallback_id = await spawn(manager, fallback)
        await settled(manager)
        assert await cancel_tool(manager, fallback, fallback_id) == denied
        explicit_owner = RequestContext("cli", "fallback", session_key="cli:fallback")
        assert json.loads(await cancel_tool(manager, explicit_owner, fallback_id))["state"] == "done"
        assert manager.statuses_for_session(None) == {}

        # Schema exposes only create/cancel without owner
        tool = SubagentTool(manager)
        properties = tool.parameters["properties"]
        assert properties["action"]["enum"] == ["create", "cancel"]
        assert "owner" not in properties
        assert tool.validate_params({"action": "create", "task": "review"}) == []
        assert tool.validate_params({"action": "cancel", "task_id": "task"}) == []
    finally:
        await loop.aclose()

    # 2. Terminal retention and active capacity are bounded
    c4 = tmp_path / "capacity"
    c4.mkdir()
    loop4, manager4, _, ctx4 = setup(c4)
    manager4.MAX_TERMINAL = 2
    manager4.MAX_ACTIVE = 1
    entered4, release4 = asyncio.Event(), asyncio.Event()

    async def run_cap(spec):
        entered4.set()
        await release4.wait()
        return AgentRunResult(messages=[], final_content="done")

    loop4.runner.run = run_cap
    try:
        first = await spawn(manager4, ctx4)
        await entered4.wait()
        with request_context(ctx4):
            assert is_tool_error_result(await SubagentTool(manager4).execute(action="create", task="overflow"))
        release4.set()
        await settled(manager4)
        for _ in range(3):
            await spawn(manager4, ctx4)
            await settled(manager4)
        assert len(manager4.runtime_statuses()) == 2
        assert len(manager4.statuses_for_session("owner", include_history=False)) == 2
        assert first not in manager4.runtime_statuses()
    finally:
        release4.set()
        await loop4.aclose()


@pytest.mark.asyncio
async def test_real_runner_iteration_limit_and_error_reporting(tmp_path):
    # 1. Iteration limit returns partial findings without success notice (background & inline)
    c2 = tmp_path / "max_iter"
    c2.mkdir()
    loop2, manager2, provider2, ctx2 = setup(c2, max_tool_iterations=1)
    (c2 / "note.txt").write_text("evidence", encoding="utf-8")
    lookup = LLMResponse(
        content="Found the relevant file; verification is still pending.",
        tool_calls=[ToolCallRequest("read", "read_file", {"path": "note.txt"})],
    )
    handoff = "note.txt contains evidence; independent verification is pending."
    provider2.chat_stream_with_retry = AsyncMock(side_effect=[
        lookup, LLMResponse(content=handoff), lookup, LLMResponse(content=None, finish_reason="error"),
    ])
    try:
        tid2 = await spawn(manager2, ctx2)
        await settled(manager2)
        status = manager2.check(tid2, "owner")
        assert status.state == "incomplete"
        assert status.stop_reason == "max_iterations"
        assert status.partial is True
        assert status.result == handoff
        final_request = provider2.chat_stream_with_retry.await_args.kwargs
        assert not final_request["tools"]
        assert any(m["role"] == "tool" and "evidence" in m["content"] for m in final_request["messages"])
        notice = await manager2.bus.consume_inbound()
        assert "completed successfully" not in notice.content
        assert notice.metadata["subagent_state"] == "incomplete"
        assert notice.metadata["subagent_partial"] is True
        assert notice.metadata["subagent_stop_reason"] == "max_iterations"
        with request_context(ctx2):
            inline = await SubagentTool(manager2).execute("create", task="verify", wait=True)
        assert is_tool_error_result(inline)
        assert "max_iterations" in inline
        assert "verification is still pending" in inline
    finally:
        await loop2.aclose()

    # 2. Failed child reports error to parent across empty_final_response & server error
    for idx, (response, stop_reason, error) in enumerate((
        (LLMResponse(content=""), "empty_final_response", "empty_final_response"),
        (LLMResponse(content=None, finish_reason="error", error_status_code=503), "error", "server"),
    )):
        c3 = tmp_path / f"failed_{idx}"
        c3.mkdir()
        loop3, m3, p3, ctx3 = setup(c3)
        p3.chat_stream_with_retry = AsyncMock(return_value=response)
        try:
            tid3 = await spawn(m3, ctx3)
            await settled(m3)
            st3 = m3.check(tid3, "owner")
            assert st3.state == "error"
            assert st3.stop_reason == stop_reason
            assert st3.error == error
            n3 = await m3.bus.consume_inbound()
            assert "completed successfully" not in n3.content
            assert n3.metadata["subagent_state"] == "error"
        finally:
            await loop3.aclose()

    # 3. Host without background consumer returns child result inline
    c4 = tmp_path / "no_bg"
    c4.mkdir()
    loop4, m4, _, ctx4 = setup(c4)
    ctx_oneshot = RequestContext("cli", "oneshot", session_key="cli:oneshot", runtime=ctx4.runtime,
                                 can_receive_background_results=False)
    loop4.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="verified"))
    try:
        with request_context(ctx_oneshot):
            result = await SubagentTool(m4).execute("create", task="verify")
        assert result == "verified"
        assert m4.get_running_count() == 0
        assert m4.bus.inbound_size == 0
    finally:
        await loop4.aclose()


@pytest.mark.asyncio
async def test_cancellation_races_and_partial_output(tmp_path):
    # 1. Queued cancel is idempotent and never admitted (begun=False/True)
    for begun in (False, True):
        c1 = tmp_path / f"queued_cancel_{begun}"
        c1.mkdir()
        loop, manager, _, ctx = setup(c1, max_concurrent_subagents=1)
        entered = asyncio.Event()
        calls = []

        async def run_q(spec):
            calls.append(_task_text(spec))
            entered.set()
            await asyncio.Event().wait()

        loop.runner.run = run_q
        try:
            await spawn(manager, ctx, "occupy")
            await entered.wait()
            queued = await spawn(manager, ctx, "queued")
            if begun:
                await asyncio.sleep(0)
            a, b = await asyncio.gather(cancel_tool(manager, ctx, queued), cancel_tool(manager, ctx, queued))
            assert json.loads(a) == json.loads(b)
            assert json.loads(a)["state"] == "cancelled"
            assert calls == ["occupy"]
            assert manager.bus.inbound_size == 1
            await manager.close()
            assert manager.bus.inbound_size == 1
            with request_context(ctx):
                assert is_tool_error_result(await SubagentTool(manager).execute(action="create", task="after close"))
        finally:
            await loop.aclose()

    # 2. Cancel preserves completed iteration output (inline=False/True)
    for inline in (False, True):
        c2 = tmp_path / f"partial_cancel_{inline}"
        c2.mkdir()
        loop, manager, provider, ctx = setup(c2)
        (c2 / "note.txt").write_text("evidence", encoding="utf-8")
        entered = asyncio.Event()
        call_count = 0

        async def chat(**kwargs):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return LLMResponse(content="Found a possible cause; not yet verified.", tool_calls=[
                    ToolCallRequest("read", "read_file", {"path": "note.txt"}),
                ])
            entered.set()
            await asyncio.Event().wait()

        provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
        try:
            if inline:
                execution = asyncio.create_task(manager.run_inline(
                    task="task", session_key=ctx.session_key, runtime=ctx.runtime,
                ))
            else:
                task_id = await spawn(manager, ctx)
            await entered.wait()
            if inline:
                task_id = next(iter(manager.statuses_for_session(ctx.session_key)))
            status = json.loads(await cancel_tool(manager, ctx, task_id))
            assert status["state"] == "cancelled"
            assert status["partial"] is True
            assert status["result"] == "Found a possible cause; not yet verified."
            if inline:
                result = await execution
                assert is_tool_error_result(result)
                assert result == f"Task cancelled.\nPartial result:\n{status['result']}"
                assert manager.bus.inbound_size == 0
            else:
                notice = await manager.bus.consume_inbound()
                assert status["result"] not in notice.content
                assert task_id in notice.content
                assert f"output_chars: {len(status['result'])}" in notice.content
                assert notice.metadata["subagent_state"] == "cancelled"
        finally:
            await loop.aclose()

    # 3. Completion wins cancel/shutdown race
    for shutdown in (False, True):
        c3 = tmp_path / f"comp_wins_{shutdown}"
        c3.mkdir()
        loop, manager, _, ctx = setup(c3)
        loop.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="finished"))
        cleaning, release = asyncio.Event(), asyncio.Event()
        exec_manager = manager._exec_session_manager
        orig_cleanup = exec_manager.terminate_by_owner

        async def gated_cleanup(owner):
            cleaning.set()
            await release.wait()
            return await orig_cleanup(owner)

        exec_manager.terminate_by_owner = gated_cleanup
        try:
            tid = await spawn(manager, ctx)
            await cleaning.wait()
            assert manager.check(tid, "owner").state == "stopping"
            cancellation = asyncio.create_task(manager.close() if shutdown else cancel_tool(manager, ctx, tid))
            await asyncio.sleep(0)
            release.set()
            await cancellation
            await settled(manager)
            state = manager.check(tid, "owner")
            assert state.state == "done"
            assert state.result == "finished"
            assert manager.bus.inbound_size == (0 if shutdown else 1)
        finally:
            release.set()
            await loop.aclose()

    # 4. Cancel wins over late execution result or late failure
    for late_failure in (False, True):
        c4 = tmp_path / f"cancel_wins_{late_failure}"
        c4.mkdir()
        loop, manager, _, ctx = setup(c4)
        entered, stopping, release = (asyncio.Event() for _ in range(3))

        async def run_late(spec, _lf=late_failure):
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                stopping.set()
                await release.wait()
                if _lf:
                    raise RuntimeError("late failure")
                return AgentRunResult(messages=[], final_content="not success")

        loop.runner.run = run_late
        try:
            tid = await spawn(manager, ctx)
            await entered.wait()
            cancelled = asyncio.create_task(cancel_tool(manager, ctx, tid))
            await stopping.wait()
            release.set()
            state = json.loads(await cancelled)
            assert state["state"] == "cancelled"
            assert state["result"] == "Task cancelled."
            assert json.loads(await cancel_tool(manager, ctx, tid)) == state
            assert manager.bus.inbound_size == 1
        finally:
            release.set()
            await loop.aclose()

    # 5. Inline caller cancel closes child without notice; targeted inline cancel preserves waiting parent
    c5 = tmp_path / "inline_caller_cancel"
    c5.mkdir()
    loop5, m5, _, ctx5 = setup(c5)
    entered5 = asyncio.Event()

    async def wait_forever(spec):
        entered5.set()
        await asyncio.Event().wait()

    loop5.runner.run = wait_forever
    try:
        with request_context(ctx5):
            inline_task = asyncio.create_task(SubagentTool(m5).execute(action="create", task="wait", wait=True))
        await entered5.wait()
        inline_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await inline_task
        assert [s.state for s in m5.statuses_for_session("owner").values()] == ["cancelled"]
        assert m5.get_running_count() == 0
        assert m5.bus.inbound_size == 0
    finally:
        await loop5.aclose()

    c6 = tmp_path / "targeted_inline_cancel"
    c6.mkdir()
    loop6, m6, _, ctx6 = setup(c6)
    entered6 = asyncio.Event()

    async def wait_forever6(spec):
        entered6.set()
        await asyncio.Event().wait()

    loop6.runner.run = wait_forever6
    try:
        with request_context(ctx6):
            parent = asyncio.create_task(SubagentTool(m6).execute(action="create", task="wait", wait=True))
        await entered6.wait()
        tid6 = next(iter(m6.statuses_for_session("owner")))
        await cancel_tool(m6, ctx6, tid6)
        assert is_tool_error_result(await parent)
        assert not parent.cancelled()
        assert m6.bus.inbound_size == 0
    finally:
        await loop6.aclose()


@pytest.mark.asyncio
async def test_suppressed_cancellation_and_cleanup_invariants(tmp_path, monkeypatch):
    # 1. Provider-suppressed cancellation cannot execute returned tools
    c1 = tmp_path / "provider_suppressed"
    c1.mkdir()
    loop1, m1, p1, ctx1 = setup(c1)
    entered1 = asyncio.Event()

    async def chat_suppress(**kwargs):
        entered1.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="write", name="write_file", arguments={"path": "resurrected.txt", "content": "bad"},
            )])

    p1.chat_stream_with_retry = AsyncMock(side_effect=chat_suppress)
    try:
        tid1 = await spawn(m1, ctx1)
        await entered1.wait()
        assert json.loads(await cancel_tool(m1, ctx1, tid1))["state"] == "cancelled"
        assert p1.chat_stream_with_retry.await_count == 1
        assert not (c1 / "resurrected.txt").exists()
        assert m1.bus.inbound_size == 1
    finally:
        await loop1.aclose()

    # 2. In-flight exec cannot launch after child cleanup
    c2 = tmp_path / "inflight_exec"
    c2.mkdir()
    with monkeypatch.context() as mp:
        loop2, m2, p2, ctx2 = setup(c2)
        exec_manager = m2._exec_session_manager
        entered2, cleaned2 = asyncio.Event(), asyncio.Event()
        terminate = exec_manager.terminate_by_owner
        execute = ExecTool._execute_session

        async def cleanup(owner):
            count = await terminate(owner)
            cleaned2.set()
            return count

        async def delayed_exec(self, *args, **kwargs):
            entered2.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                await cleaned2.wait()
            return await execute(self, *args, **kwargs)

        mp.setattr(exec_manager, "terminate_by_owner", cleanup)
        mp.setattr(ExecTool, "_execute_session", delayed_exec)
        p2.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content=None, tool_calls=[
            ToolCallRequest("late", "exec", {"command": "echo late", "yield_time_ms": 0}),
        ]))
        start = AsyncMock(wraps=exec_manager.start)
        mp.setattr(exec_manager, "start", start)
        try:
            tid2 = await spawn(m2, ctx2)
            await asyncio.wait_for(entered2.wait(), 10)
            status = await m2.cancel(tid2, "owner")
            assert status.state == "cancelled"
            assert tid2 not in m2._tasks
            start.assert_not_awaited()
        finally:
            await loop2.aclose()

    # 3. Tool-suppressed cancellation cannot start next tool
    c3 = tmp_path / "tool_suppressed"
    c3.mkdir()
    loop3, m3, p3, ctx3 = setup(c3)
    entered3 = asyncio.Event()
    calls3 = []

    class PauseTool(Tool):
        _scopes = frozenset({"core", "subagent"})
        name = "pause"
        description = "Wait for a signal."
        parameters = {"type": "object", "properties": {}}

        async def execute(self, **kwargs):
            calls3.append("pause")
            entered3.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return "suppressed"

    loop3.tools.register(PauseTool())
    p3.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content=None,
        tool_calls=[ToolCallRequest(id=str(i), name="pause", arguments={}) for i in range(2)],
    ))
    try:
        tid3 = await spawn(m3, ctx3)
        await entered3.wait()
        assert json.loads(await cancel_tool(m3, ctx3, tid3))["state"] == "cancelled"
        assert calls3 == ["pause"]
        assert p3.chat_stream_with_retry.await_count == 1
    finally:
        await loop3.aclose()

    # 4. Cleanup failure survives status eviction and shutdown retries
    c4 = tmp_path / "cleanup_failure"
    c4.mkdir()
    loop4, m4, _, ctx4 = setup(c4)
    m4.MAX_TERMINAL = 1
    loop4.runner.run = AsyncMock(return_value=AgentRunResult(
        messages=[], final_content="x" * (m4.settings_store.current.max_tool_result_chars + 1),
    ))
    em4 = m4._exec_session_manager
    orig_cleanup4 = em4.terminate_by_owner
    em4.terminate_by_owner = AsyncMock(side_effect=RuntimeError("cleanup failed"))
    try:
        tid4 = await spawn(m4, ctx4)
        await settled(m4)
        state4 = m4.check(tid4, "owner")
        assert state4.state == "error"
        assert "cleanup failed" in state4.error
        assert json.loads(await cancel_tool(m4, ctx4, tid4))["state"] == "error"
        em4.terminate_by_owner.assert_awaited_once_with(f"subagent:{tid4}")
        em4.terminate_by_owner = orig_cleanup4
        assert m4.bus.inbound_size == 1
        assert tid4 in m4._tasks
        assert len(m4._tasks[tid4].outcome.result) == m4.settings_store.current.max_tool_result_chars
        newer4 = await spawn(m4, ctx4)
        await settled(m4)
        assert m4.check(newer4, "owner").state == "done"
        m4.MAX_ACTIVE = 1
        with request_context(ctx4):
            assert is_tool_error_result(await SubagentTool(m4).execute(action="create", task="over capacity"))
        await m4.close()
        assert not m4._tasks
        assert list(m4.runtime_statuses()) == [newer4]
    finally:
        await loop4.aclose()

    # 5. Cleanup wait is bounded and repeated cancel/close does not interrupt it
    c5 = tmp_path / "cleanup_bounded"
    c5.mkdir()
    loop5, m5, _, ctx5 = setup(c5)
    m5.CANCEL_WAIT_SECONDS = 0.02
    loop5.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="done"))
    cleaning5, release5 = asyncio.Event(), asyncio.Event()
    orig5 = m5._exec_session_manager.terminate_by_owner

    async def cleanup5(owner):
        cleaning5.set()
        await release5.wait()
        return await orig5(owner)

    m5._exec_session_manager.terminate_by_owner = cleanup5
    try:
        tid5 = await spawn(m5, ctx5)
        rec5 = m5._tasks[tid5]
        status5 = rec5.status
        await cleaning5.wait()
        assert json.loads(await asyncio.wait_for(cancel_tool(m5, ctx5, tid5), 1))["state"] == "stopping"
        await asyncio.wait_for(m5.close(), 1)
        assert status5.state == "stopping"
        assert m5.get_running_count() == 1
        assert not rec5.cleanup_task.done()
    finally:
        release5.set()
        await asyncio.wait_for(settled(m5), 2)
        await loop5.aclose()
    assert status5.state == "done"
    assert m5.bus.inbound_size == 0

    # 6. Resistant dependency has bounded stop and no late result across cancel/session/close/inline
    for operation in ("cancel", "session", "close", "inline"):
        c6 = tmp_path / f"resistant_{operation}"
        c6.mkdir()
        loop6, m6, p6, ctx6 = setup(c6, max_concurrent_subagents=1)
        m6.CANCEL_WAIT_SECONDS = 0.02
        entered6, cancelled6, release6 = (asyncio.Event() for _ in range(3))

        async def chat_resist(**kwargs):
            entered6.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled6.set()
                await release6.wait()
                return LLMResponse(content="must not publish", tool_calls=[ToolCallRequest(
                    id="late", name="write_file", arguments={"path": "late.txt", "content": "bad"},
                )])

        p6.chat_stream_with_retry = AsyncMock(side_effect=chat_resist)
        inline_t = None
        try:
            if operation == "inline":
                with request_context(ctx6):
                    inline_t = asyncio.create_task(SubagentTool(m6).execute(action="create", task="wait", wait=True))
                await entered6.wait()
                tid6 = next(iter(m6.statuses_for_session("owner")))
            else:
                tid6 = await spawn(m6, ctx6)
                await entered6.wait()
            record6 = m6._tasks[tid6]
            status6 = record6.status
            if operation == "cancel":
                res = await asyncio.wait_for(cancel_tool(m6, ctx6, tid6), 1)
                assert json.loads(res)["state"] == "stopping"
            elif operation == "session":
                assert await asyncio.wait_for(m6.cancel_by_session("owner"), 1) == 1
            elif operation == "close":
                await asyncio.wait_for(m6.close(), 1)
            else:
                inline_t.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(inline_t, 1)
            assert cancelled6.is_set()
            assert status6.state == "stopping"
            assert m6.get_running_count() == 1
            assert m6._run_slots.locked()
            assert record6.cleanup_task.done()
            assert json.loads(await cancel_tool(m6, ctx6, tid6))["state"] == "stopping"
            assert m6.bus.inbound_size == 0
        finally:
            release6.set()
            await asyncio.wait_for(settled(m6), 2)
            await loop6.aclose()
        assert status6.state == "cancelled"
        assert not (c6 / "late.txt").exists()
        assert p6.chat_stream_with_retry.await_count == 1
        assert m6.get_running_count() == 0
        assert m6.bus.inbound_size == (1 if operation == "cancel" else 0)


@pytest.mark.asyncio
async def test_real_task_process_cleanup_preserves_sibling_parent_and_work_products(tmp_path):
    for ending in ("done", "error", "cancel"):
        case_dir = tmp_path / f"proc_{ending}"
        case_dir.mkdir()
        loop = _make_isolated_loop(case_dir)
        manager = loop.subagents
        exec_manager = loop._exec_session_manager
        runtime = LLMRuntime.capture(loop.provider, "test", context_window_tokens=128000)
        ctx = RequestContext("websocket", "route", session_key="owner", runtime=runtime)
        script = case_dir / "worker.py"
        script.write_text("import sys\nprint('READY', flush=True)\nfor line in sys.stdin:\n print(line.strip(), flush=True)\n")
        argv = [sys.executable, "-u", str(script)]
        command = subprocess.list2cmdline(argv) if os.name == "nt" else shlex.join(argv)
        kwargs = {"command": command, "yield_time_ms": 100, "timeout": 60}
        if os.name == "nt":
            kwargs["shell"] = "cmd"
        events = {name: asyncio.Event() for name in ["one", "two"]}
        releases = {name: asyncio.Event() for name in events}
        exec_ids = {}
        processes = {}

        async def run(spec, _ending=ending):
            name = _task_text(spec)
            written = await spec.tools.execute("write_file", {"path": f"{name}-output.txt", "content": name})
            assert not is_tool_error_result(written), written
            output = await spec.tools.execute("exec", kwargs)
            assert not is_tool_error_result(output), output
            exec_ids[name] = re.search(r"session_id: (\w+)", output).group(1)
            events[name].set()
            await releases[name].wait()
            if name == "one" and _ending == "error":
                raise RuntimeError("task failed")
            return AgentRunResult(messages=[], final_content="finished")

        loop.runner.run = run
        try:
            with request_context(ctx):
                output = await loop.tools.execute("exec", kwargs)
            parent_id = re.search(r"session_id: (\w+)", output).group(1)
            one = await spawn(manager, ctx, "one")
            two = await spawn(manager, ctx, "two")
            await asyncio.wait_for(asyncio.gather(*(event.wait() for event in events.values())), 15)
            for name, session_id in {**exec_ids, "parent": parent_id}.items():
                processes[name] = exec_manager._sessions[session_id].process
            assert [s.session_id for s in await exec_manager.list(owner_session_key="owner")] == [parent_id]
            with pytest.raises(KeyError):
                await exec_manager.write(
                    session_id=parent_id, chars=None, close_stdin=False, terminate=True,
                    yield_time_ms=0, max_output_chars=1000, owner_session_key=f"subagent:{one}",
                )
            if ending == "cancel":
                await cancel_tool(manager, ctx, one)
            else:
                releases["one"].set()
                await asyncio.gather(manager._running_tasks[one], return_exceptions=True)
            expected = {"cancel": "cancelled", "error": "error", "done": "done"}[ending]
            assert manager.check(one, "owner").state == expected
            assert await asyncio.wait_for(processes["one"].wait(), timeout=5) is not None
            with pytest.raises(KeyError):
                await exec_manager.write(
                    session_id=exec_ids["one"], chars=None, close_stdin=False, terminate=False,
                    yield_time_ms=0, max_output_chars=1000, owner_session_key=f"subagent:{one}",
                )
            for session_id, owner in [(exec_ids["two"], f"subagent:{two}"), (parent_id, "owner")]:
                poll = await exec_manager.write(
                    session_id=session_id, chars="SURVIVED\n", close_stdin=False, terminate=False,
                    yield_time_ms=1000, max_output_chars=1000, owner_session_key=owner,
                )
                assert not poll.done
                assert "SURVIVED" in poll.output
            assert script.exists()
            assert await manager.cancel_by_session("owner") == 1
            assert manager.bus.inbound_size == 1
            await manager.close()
            parent_poll = await exec_manager.write(
                session_id=parent_id, chars="STILL ALIVE\n", close_stdin=False, terminate=False,
                yield_time_ms=1000, max_output_chars=1000, owner_session_key="owner",
            )
            assert not parent_poll.done and "STILL ALIVE" in parent_poll.output
        finally:
            await loop.aclose()
        assert all(proc.returncode is not None for proc in processes.values())
        assert not exec_manager.has_pending_work
        assert script.exists()
        assert (case_dir / "one-output.txt").read_text() == "one"
        assert (case_dir / "two-output.txt").read_text() == "two"
