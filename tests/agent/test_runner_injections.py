from __future__ import annotations

import asyncio
import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.runner_helpers import make_run_spec
from agent.session_helpers import make_agent_loop, run_session, visible_message
from nanobot.agent.context import TranscriptInput
from nanobot.agent.session_inbox import SessionInbox
from nanobot.agent.tools.context import RequestContext
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import LLMResponse, ToolCallRequest

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


def _make_injection_callback(queue: asyncio.Queue):
    """Return an async callback that drains *queue* into a list of dicts."""
    async def inject_cb():
        items = []
        while not queue.empty():
            items.append(await queue.get())
        return items
    return inject_cb


def _make_loop(tmp_path, *, recovery_admission=None):
    from nanobot.bus.queue import MessageBus

    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"

    with patch("nanobot.agent.loop.SubagentManager") as mock_sub_mgr:
        mock_sub_mgr.return_value.cancel_by_session = AsyncMock(return_value=0)
        mock_sub_mgr.return_value.close = AsyncMock()
        loop = make_agent_loop(
            context_builder=MagicMock(workspace=tmp_path),
            bus=bus,
            provider=provider,
            workspace=tmp_path,
            recovery_admission=recovery_admission,
        )
    return loop


@pytest.mark.asyncio
async def test_drain_injections_normalization_filtering_and_error_handling():
    from nanobot.agent.runner import AgentRunner
    from nanobot.bus.events import InboundMessage

    provider = MagicMock()
    runner = AgentRunner()
    tools = MagicMock()
    tools.get_definitions.return_value = []

    def _spec(cb):
        return make_run_spec(
            provider,
            initial_messages=[],
            tools=tools,
            model="m",
            max_iterations=1,
            max_tool_result_chars=1000,
            injection_callback=cb,
        )

    # No callback returns empty
    assert await runner._drain_injections(_spec(None)) == []

    # Extracts content from InboundMessage list
    async def cb_basic():
        return [
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content="hello"),
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content="world"),
        ]

    assert await runner._drain_injections(_spec(cb_basic)) == [
        {"role": "user", "content": "hello"},
        {"role": "user", "content": "world"},
    ]

    # Keeps entire callback snapshot without truncating
    async def cb_snapshot():
        return [
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content=f"msg{i}")
            for i in range(8)
        ]

    assert await runner._drain_injections(_spec(cb_snapshot)) == [
        {"role": "user", "content": f"msg{i}"} for i in range(8)
    ]

    # Skips empty / whitespace InboundMessage content
    async def cb_empty_inbound():
        return [
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content=""),
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content="   "),
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content="valid"),
        ]

    assert await runner._drain_injections(_spec(cb_empty_inbound)) == [
        {"role": "user", "content": "valid"}
    ]

    # Filters empty/non-user/None dict payloads while keeping valid string & multimodal content
    multimodal = [{"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}}]

    async def cb_dicts():
        return [
            {"role": "user", "content": ""},
            {"role": "user", "content": "   "},
            {"role": "user", "content": None},
            {"role": "assistant", "content": "should not be re-injected as user"},
            None,
            {"role": "user", "content": "valid"},
            {"role": "user", "content": multimodal},
        ]

    assert await runner._drain_injections(_spec(cb_dicts)) == [
        {"role": "user", "content": "valid"},
        {"role": "user", "content": multimodal},
    ]

    # Skips generic objects with None or empty content
    async def cb_objects():
        return [
            SimpleNamespace(content=None),
            SimpleNamespace(content=""),
            SimpleNamespace(content="valid"),
        ]

    assert await runner._drain_injections(_spec(cb_objects)) == [
        {"role": "user", "content": "valid"}
    ]

    # Handles callback exceptions cleanly
    async def cb_boom():
        raise RuntimeError("boom")

    assert await runner._drain_injections(_spec(cb_boom)) == []


@pytest.mark.asyncio
async def test_checkpoint1_and_terminal_wait_ordering():
    from nanobot.agent.runner import AgentRunner
    from nanobot.bus.events import InboundMessage

    # Checkpoint 1 injects follow-up immediately after tool execution
    cp1_provider = MagicMock()
    cp1_calls = {"n": 0}
    cp1_captured = []

    async def cp1_chat(*, messages, **kwargs):
        cp1_calls["n"] += 1
        cp1_captured.append(list(messages))
        if cp1_calls["n"] == 1:
            return LLMResponse(
                content="using tool",
                tool_calls=[ToolCallRequest(id="c1", name="read_file", arguments={"path": "x"})],
                usage=None,
            )
        return LLMResponse(content="final answer", tool_calls=[], usage=None)

    cp1_provider.chat_stream_with_retry = cp1_chat
    cp1_tools = MagicMock()
    cp1_tools.get_definitions.return_value = []
    cp1_queue: asyncio.Queue = asyncio.Queue()

    async def cp1_execute(*_args, **_kwargs):
        await cp1_queue.put(
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content="follow-up question")
        )
        return "file content"

    cp1_tools.execute = AsyncMock(side_effect=cp1_execute)
    cp1_result = await AgentRunner().run(make_run_spec(
        cp1_provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=cp1_tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(cp1_queue),
    ))
    assert cp1_result.had_injections is True
    assert cp1_result.final_content == "final answer"
    assert cp1_calls["n"] == 2
    injected = [
        m for m in cp1_captured[-1]
        if m.get("role") == "user" and m.get("content") == "follow-up question"
    ]
    assert len(injected) == 1

    # Terminal wait does not block the next iteration after tool calls
    term_provider = MagicMock()
    second_request_started = asyncio.Event()
    allow_final_response = asyncio.Event()
    terminal_wait_started = asyncio.Event()
    release_terminal_result = asyncio.Event()
    term_calls = 0
    terminal_result_delivered = False

    async def term_chat(*, messages, **kwargs):
        nonlocal term_calls
        term_calls += 1
        if term_calls == 1:
            return LLMResponse(
                content="working",
                tool_calls=[ToolCallRequest(id="c1", name="read_file", arguments={"path": "x"})],
            )
        if term_calls == 2:
            second_request_started.set()
            await allow_final_response.wait()
            return LLMResponse(content="main work finished", tool_calls=[])
        return LLMResponse(content="combined final answer", tool_calls=[])

    async def drain_available():
        return []

    async def wait_at_terminal():
        nonlocal terminal_result_delivered
        if terminal_result_delivered:
            return []
        terminal_wait_started.set()
        await release_terminal_result.wait()
        terminal_result_delivered = True
        return [
            InboundMessage(
                channel="system", sender_id="subagent", chat_id="c", content="background result",
            )
        ]

    term_provider.chat_stream_with_retry = term_chat
    term_tools = MagicMock()
    term_tools.get_definitions.return_value = []
    term_tools.execute = AsyncMock(return_value="file content")
    run_task = asyncio.create_task(AgentRunner().run(make_run_spec(
        term_provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=term_tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=drain_available,
        terminal_injection_callback=wait_at_terminal,
    )))
    await asyncio.wait_for(second_request_started.wait(), timeout=1.0)
    assert not terminal_wait_started.is_set()
    allow_final_response.set()
    await asyncio.wait_for(terminal_wait_started.wait(), timeout=1.0)
    assert not run_task.done()
    release_terminal_result.set()
    term_result = await asyncio.wait_for(run_task, timeout=1.0)
    assert term_calls == 3
    assert term_result.had_injections is True
    assert term_result.final_content == "combined final answer"

    # Goal continuation precedes terminal wait
    goal_provider = MagicMock()
    goal_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="goal checkpoint", tool_calls=[]),
        LLMResponse(content="goal complete", tool_calls=[]),
    ])
    goal_tools = MagicMock()
    goal_tools.get_definitions.return_value = []
    continuation_checks = 0
    terminal_waits = 0

    async def continue_goal():
        nonlocal continuation_checks
        continuation_checks += 1
        return "Continue the active goal." if continuation_checks == 1 else None

    async def wait_goal_terminal():
        nonlocal terminal_waits
        terminal_waits += 1
        return []

    goal_result = await AgentRunner().run(make_run_spec(
        goal_provider,
        initial_messages=[{"role": "user", "content": "complete the goal"}],
        tools=goal_tools,
        model="test-model",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=drain_available,
        terminal_injection_callback=wait_goal_terminal,
        continuation_callback=continue_goal,
    ))
    assert goal_provider.chat_stream_with_retry.await_count == 2
    assert terminal_waits == 1
    assert goal_result.final_content == "goal complete"


@pytest.mark.asyncio
async def test_checkpoint2_resuming_stream_history_and_uncapped_cycles():
    from nanobot.agent.hook import AgentHook, AgentHookContext
    from nanobot.agent.runner import AgentRunner
    from nanobot.bus.events import InboundMessage

    tools = MagicMock()
    tools.get_definitions.return_value = []

    # Default had_injections is False without injections
    noop_provider = MagicMock()
    noop_provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="done", tool_calls=[], usage=None)
    )
    noop_result = await AgentRunner().run(make_run_spec(
        noop_provider,
        initial_messages=[{"role": "user", "content": "hi"}],
        tools=tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert noop_result.had_injections is False

    # Checkpoint 2 injects after final response with resuming stream and preserves history
    cp2_provider = MagicMock()
    cp2_calls = {"n": 0}
    cp2_captured = []
    stream_end_calls = []
    cp2_queue: asyncio.Queue = asyncio.Queue()

    class TrackingHook(AgentHook):
        def wants_streaming(self) -> bool:
            return True

        async def on_stream_end(self, context: AgentHookContext, *, resuming: bool) -> None:
            stream_end_calls.append(resuming)

        def finalize_content(self, context: AgentHookContext, content: str | None) -> str | None:
            return content

    async def cp2_chat(*, messages, on_content_delta=None, **kwargs):
        cp2_calls["n"] += 1
        cp2_captured.append([dict(message) for message in messages])
        if cp2_calls["n"] == 1:
            await cp2_queue.put(
                InboundMessage(channel="cli", sender_id="u", chat_id="c", content="follow-up question")
            )
            return LLMResponse(content="first answer", tool_calls=[], usage=None)
        return LLMResponse(content="second answer", tool_calls=[], usage=None)

    cp2_provider.chat_stream_with_retry = cp2_chat
    cp2_result = await AgentRunner().run(make_run_spec(
        cp2_provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=TrackingHook(),
        injection_callback=_make_injection_callback(cp2_queue),
    ))
    assert cp2_result.had_injections is True
    assert cp2_result.final_content == "second answer"
    assert cp2_calls["n"] == 2
    assert stream_end_calls[0] is True
    assert stream_end_calls[-1] is False
    assert cp2_captured[-1] == [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "first answer", "_meta": {"response_input_ids": []}},
        {"role": "user", "content": "follow-up question"},
    ]
    assert [message for message in cp2_result.messages if message.get("role") == "assistant"] == [
        {"role": "assistant", "content": "first answer", "_meta": {"response_input_ids": []}},
        {"role": "assistant", "content": "second answer", "_meta": {"response_input_ids": []}},
    ]

    # Injection cycles are not stopped by an arbitrary cap
    cap_provider = MagicMock()
    cap_calls = {"n": 0}
    cap_queue: asyncio.Queue = asyncio.Queue()

    async def cap_chat(*, messages, **kwargs):
        cap_calls["n"] += 1
        if cap_calls["n"] <= 7:
            await cap_queue.put(InboundMessage(
                channel="cli", sender_id="u", chat_id="c", content=f"msg-{cap_calls['n']}",
            ))
        return LLMResponse(content=f"answer-{cap_calls['n']}", tool_calls=[], usage=None)

    cap_provider.chat_stream_with_retry = cap_chat
    cap_result = await AgentRunner().run(make_run_spec(
        cap_provider,
        initial_messages=[{"role": "user", "content": "start"}],
        tools=tools,
        model="test-model",
        max_iterations=20,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(cap_queue),
    ))
    assert cap_result.had_injections is True
    assert cap_calls["n"] == 8


@pytest.mark.asyncio
async def test_length_recovery_chain_and_truncated_followup_iteration_budget():
    from nanobot.agent.hook import AgentHook, AgentHookContext
    from nanobot.agent.runner import AgentRunner
    from nanobot.bus.events import InboundMessage

    tools = MagicMock()
    tools.get_definitions.return_value = []

    # Injected follow-up starts a fresh length recovery chain
    chain_provider = MagicMock()
    responses = [
        LLMResponse(content="first-1 ", finish_reason="length"),
        LLMResponse(content="first-2 ", finish_reason="length"),
        LLMResponse(content="first-3 ", finish_reason="length"),
        LLMResponse(content="first-final", finish_reason="stop"),
        LLMResponse(content="follow-up ", finish_reason="length"),
        LLMResponse(content="answer", finish_reason="stop"),
    ]
    chain_queue: asyncio.Queue = asyncio.Queue()
    chain_calls = 0

    async def chain_chat(**_kwargs):
        nonlocal chain_calls
        chain_calls += 1
        if chain_calls == 4:
            await chain_queue.put(InboundMessage(
                channel="cli", sender_id="u", chat_id="c", content="follow-up question"
            ))
        return responses[chain_calls - 1]

    chain_provider.chat_stream_with_retry = chain_chat
    chain_result = await AgentRunner().run(make_run_spec(
        chain_provider,
        initial_messages=[{"role": "user", "content": "give a long answer"}],
        tools=tools,
        model="test-model",
        max_iterations=8,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(chain_queue),
    ))
    assert chain_result.had_injections is True
    assert chain_result.final_content == "follow-up answer"
    assert chain_calls == 6

    # Truncated answer follow-up requires remaining iteration budget
    for max_iterations in (1, 3):
        provider = MagicMock()
        queue: asyncio.Queue = asyncio.Queue()
        requests = []
        endings = []

        class StreamingHook(AgentHook):
            def wants_streaming(self) -> bool:
                return True

            async def on_stream_end(self, context: AgentHookContext, *, resuming: bool) -> None:
                endings.append((resuming, context.stream_continues_current_message))

        async def trunc_chat(*, messages, on_content_delta=None, q=queue, reqs=requests, **kwargs):
            reqs.append([dict(message) for message in messages])
            if len(reqs) == 1:
                q.put_nowait({"role": "user", "content": "Never mind. What is 2+2?"})
                if on_content_delta is not None:
                    await on_content_delta("Unfinished old answer: ")
                return LLMResponse(content="Unfinished old answer: ", finish_reason="length")
            return LLMResponse(content="4", finish_reason="stop")

        provider.chat_stream_with_retry = trunc_chat
        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "old question"}],
            tools=tools,
            model="test-model",
            max_iterations=max_iterations,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=StreamingHook(),
            injection_callback=_make_injection_callback(queue),
        ))
        assert len(requests) == 2, f"max_iterations={max_iterations}"
        second_request = "\n".join(str(message.get("content", "")) for message in requests[1])
        if max_iterations == 1:
            assert "Never mind. What is 2+2?" not in second_request
            assert queue.get_nowait()["content"] == "Never mind. What is 2+2?"
            assert result.had_injections is False
            assert result.final_content == "Unfinished old answer:\n\n4"
            assert "Continue the same response from its exact endpoint" in second_request
        else:
            assert result.final_content == "4"
            assert endings[0] == (True, False)
            assert "Never mind. What is 2+2?" in second_request
            assert queue.empty()
            assert "Continue the same response from its exact endpoint" not in second_request


@pytest.mark.asyncio
async def test_loop_injected_followups_preserve_media_runtime_context_and_hidden_subagent(tmp_path):
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.runtime_context import (
        RUNTIME_CONTEXT_MESSAGE_META,
        RuntimeContextBlock,
        public_history_message,
        wrap_runtime_context_lines,
    )
    from nanobot.session.history_visibility import HIDDEN_HISTORY_META

    # 1. Image media preserved on injected follow-up
    media_dir = tmp_path / "media"
    media_dir.mkdir()
    image_path = media_dir / "followup.png"
    image_path.write_bytes(base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yF9kAAAAASUVORK5CYII="
    ))
    media_provider = MagicMock(aclose=AsyncMock())
    media_provider.get_default_model.return_value = "test-model"
    media_captured: list[list[dict]] = []
    media_calls = {"n": 0}
    media_queue: asyncio.Queue = asyncio.Queue()

    async def media_chat(*, messages, **kwargs):
        media_calls["n"] += 1
        media_captured.append(list(messages))
        if media_calls["n"] == 1:
            await media_queue.put(InboundMessage(
                channel="cli", sender_id="u", chat_id="c", content="", media=[str(image_path)],
            ))
            return LLMResponse(content="first answer", tool_calls=[], usage=None)
        return LLMResponse(content="second answer", tool_calls=[], usage=None)

    media_provider.chat_stream_with_retry = media_chat
    media_loop = make_agent_loop(
        bus=MessageBus(), provider=media_provider, workspace=media_dir, model="test-model",
    )
    media_loop.tools.get_definitions = MagicMock(return_value=[])
    try:
        media_runtime = media_loop.llm_runtime()
        media_result = await media_loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "hello"}], current_message=None),
            runtime=media_runtime,
            request_context=RequestContext(channel="cli", chat_id="c", runtime=media_runtime),
            pending_queue=media_queue,
        )
        assert media_result.final_content == "second answer"
        assert media_result.had_injections is True
        assert media_calls["n"] == 2
        injected_user_messages = [
            message for message in media_captured[-1]
            if message.get("role") == "user" and isinstance(message.get("content"), list)
        ]
        assert injected_user_messages
        assert any(
            block.get("type") == "image_url"
            for block in injected_user_messages[-1]["content"]
            if isinstance(block, dict)
        )
    finally:
        await media_loop.aclose()

    # 2. Pending injections each resolve their own runtime context
    ctx_dir = tmp_path / "runtime_ctx"
    ctx_dir.mkdir()
    ctx_provider = MagicMock(aclose=AsyncMock())
    ctx_provider.get_default_model.return_value = "test-model"
    ctx_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="first answer", tool_calls=[], usage=None),
        LLMResponse(content="second answer", tool_calls=[], usage=None),
    ])
    ctx_loop = make_agent_loop(
        bus=MessageBus(), provider=ctx_provider, workspace=ctx_dir, model="test-model",
    )
    ctx_loop.tools.get_definitions = MagicMock(return_value=[])
    seen_contexts = []

    async def provide_identity(request):
        seen_contexts.append((
            request.channel,
            request.chat_id,
            request.sender_id,
            request.message_id,
            request.session_key,
            request.original_user_text,
            request.metadata["sender_name"],
            request.metadata["thread_id"],
        ))
        return RuntimeContextBlock(
            source="identity",
            content=wrap_runtime_context_lines([
                " | ".join(str(value) for value in seen_contexts[-1]),
            ]),
        )

    try:
        ctx_loop.register_runtime_context_provider(provide_identity)
        session = await ctx_loop.sessions.state.get("telegram:group-1")
        ctx_queue: asyncio.Queue = asyncio.Queue()
        await ctx_queue.put(InboundMessage(
            channel="telegram",
            sender_id="user-b",
            chat_id="group-1",
            content="follow-up from the second speaker",
            metadata={"message_id": "message-2", "sender_name": "Bob", "thread_id": "topic-7"},
        ))
        await ctx_queue.put(InboundMessage(
            channel="telegram",
            sender_id="user-c",
            chat_id="group-1",
            content="another follow-up",
            metadata={"message_id": "message-3", "sender_name": "Carol", "thread_id": "topic-7"},
        ))
        ctx_runtime = ctx_loop.llm_runtime()
        ctx_result = await ctx_loop._run_agent_loop(
            TranscriptInput(
                history=[{"role": "user", "content": "initial message from user A"}],
                current_message=None,
            ),
            runtime=ctx_runtime,
            session=session,
            request_context=RequestContext(
                channel="telegram", chat_id="group-1", session_key=session.key, runtime=ctx_runtime,
            ),
            pending_queue=ctx_queue,
        )
        assert seen_contexts == [
            (
                "telegram", "group-1", "user-b", "message-2", session.key,
                "follow-up from the second speaker", "Bob", "topic-7",
            ),
            (
                "telegram", "group-1", "user-c", "message-3", session.key,
                "another follow-up", "Carol", "topic-7",
            ),
        ]
        injected = [message for message in ctx_result.messages if message.get("role") == "user"][-2:]
        assert str(injected[0]["content"]).startswith("follow-up from the second speaker\n\n")
        assert str(injected[1]["content"]).startswith("another follow-up\n\n")
        model_messages = ctx_provider.chat_stream_with_retry.await_args_list[-1].kwargs["messages"]
        assert "telegram | group-1 | user-b | message-2" in str(model_messages)
        assert "Bob | topic-7" in str(model_messages)
        assert "telegram | group-1 | user-c | message-3" in str(model_messages)
        assert "Carol | topic-7" in str(model_messages)
        assert all(
            message["_meta"][RUNTIME_CONTEXT_MESSAGE_META]["sources"] == ["workspace_access", "identity"]
            for message in injected
        )
        ctx_loop._save_turn(session, ctx_result.messages, skip=1)
        persisted = [message for message in session.messages if message.get("role") == "user"][-2:]
        assert "telegram | group-1 | user-b | message-2" in str(persisted[0]["content"])
        assert "telegram | group-1 | user-c | message-3" in str(persisted[1]["content"])
        assert [public_history_message(message)["content"] for message in persisted] == [
            "follow-up from the second speaker",
            "another follow-up",
        ]
    finally:
        await ctx_loop.aclose()

    # 3. Subagent pending injection stays hidden history and is not merged with visible follow-up
    sub_dir = tmp_path / "subagent_hidden"
    sub_dir.mkdir()
    sub_provider = MagicMock(aclose=AsyncMock())
    sub_provider.get_default_model.return_value = "test-model"
    sub_calls = {"n": 0}
    payload = (
        "[Subagent 'x' completed successfully]\n\n"
        "Task: t\n\n"
        "Result:\nr\n\n"
        "Summarize this naturally for the user."
    )
    sub_queue: asyncio.Queue = asyncio.Queue()

    async def sub_chat(*, messages, **kwargs):
        sub_calls["n"] += 1
        if sub_calls["n"] == 1:
            await sub_queue.put(InboundMessage(
                channel="cli", sender_id="user", chat_id="c", content="visible follow-up",
            ))
            await sub_queue.put(InboundMessage(
                channel="system",
                sender_id="subagent",
                chat_id="cli:c",
                content=payload,
                metadata={"injected_event": "subagent_result", "subagent_task_id": "sub-1"},
            ))
            return LLMResponse(content="first answer", tool_calls=[], usage=None)
        return LLMResponse(content="second answer", tool_calls=[], usage=None)

    sub_provider.chat_stream_with_retry = sub_chat
    sub_loop = make_agent_loop(
        bus=MessageBus(), provider=sub_provider, workspace=sub_dir, model="test-model",
    )
    sub_loop.tools.get_definitions = MagicMock(return_value=[])
    try:
        sub_runtime = sub_loop.llm_runtime()
        sub_result = await sub_loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "hello"}], current_message=None),
            runtime=sub_runtime,
            request_context=RequestContext(channel="cli", chat_id="c", runtime=sub_runtime),
            pending_queue=sub_queue,
        )
        assert sub_result.final_content == "second answer"
        assert sub_result.had_injections is True
        assert sub_calls["n"] == 2
        injected_users = [
            message for message in sub_result.messages if message.get("role") == "user"
        ][-2:]
        assert [visible_message(message)["content"] for message in injected_users] == [
            "visible follow-up", payload,
        ]
        assert injected_users[1][HIDDEN_HISTORY_META] == {
            "kind": "subagent_result",
            "subagent_task_id": "sub-1",
        }
        assert injected_users[1]["injected_event"] == "subagent_result"
    finally:
        await sub_loop.aclose()


@pytest.mark.asyncio
async def test_injected_message_merging_and_marker_preservation():
    from nanobot.agent.context_governance import ContextGovernor
    from nanobot.agent.runner import AgentRunner
    from nanobot.runtime_context import (
        RUNTIME_CONTEXT_HISTORY_META,
        RUNTIME_CONTEXT_MESSAGE_META,
        RuntimeContextBlock,
        append_runtime_context,
        public_history_message,
    )
    from nanobot.session.recovery import PENDING_FOLLOWUP_ID_KEY

    # Model request merges adjacent injected user messages without losing media or mutating history
    provider = MagicMock()
    call_count = {"n": 0}
    captured_messages = []

    async def chat_stream_with_retry(*, messages, **kwargs):
        call_count["n"] += 1
        captured_messages.append([dict(message) for message in messages])
        if call_count["n"] == 1:
            return LLMResponse(content="first answer", tool_calls=[], usage=None)
        return LLMResponse(content="second answer", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = MagicMock()
    tools.get_definitions.return_value = []

    async def inject_cb():
        if call_count["n"] == 1:
            return [
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                        {"type": "text", "text": "look at this"},
                    ],
                },
                {"role": "user", "content": "and answer briefly"},
            ]
        return []

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=inject_cb,
    ))
    assert result.final_content == "second answer"
    assert call_count["n"] == 2
    user_messages = [message for message in captured_messages[-1] if message.get("role") == "user"]
    assert len(user_messages) == 2
    injected = user_messages[-1]
    assert isinstance(injected["content"], list)
    assert any(
        block.get("type") == "image_url"
        for block in injected["content"]
        if isinstance(block, dict)
    )
    assert any(
        block.get("type") == "text" and block.get("text") == "and answer briefly"
        for block in injected["content"]
        if isinstance(block, dict)
    )
    assert [message["content"] for message in result.messages[-3:-1]] == [
        [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
            {"type": "text", "text": "look at this"},
        ],
        "and answer briefly",
    ]

    # Recovery follow-ups remain separate when appended
    recovery_messages = [{"role": "user", "content": "first", PENDING_FOLLOWUP_ID_KEY: "one"}]
    AgentRunner._append_injected_messages(
        recovery_messages,
        [{"role": "user", "content": "second", PENDING_FOLLOWUP_ID_KEY: "two"}],
    )
    assert [message["content"] for message in recovery_messages] == ["first", "second"]
    assert [message[PENDING_FOLLOWUP_ID_KEY] for message in recovery_messages] == ["one", "two"]

    # Merging adjacent user messages for the model preserves runtime context markers with media
    first_visible = [
        {"type": "text", "text": "first"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
    ]
    first_content, first_marker = append_runtime_context(
        first_visible,
        [RuntimeContextBlock(source="first", content="private first")],
    )
    second_content, second_marker = append_runtime_context(
        "second",
        [RuntimeContextBlock(source="second", content="private second")],
    )
    marker_messages: list[dict] = []
    AgentRunner._append_injected_messages(marker_messages, [
        {
            "role": "user",
            "content": first_content,
            "_meta": {RUNTIME_CONTEXT_MESSAGE_META: first_marker},
        },
        {
            "role": "user",
            "content": second_content,
            "_meta": {RUNTIME_CONTEXT_MESSAGE_META: second_marker},
        },
    ])
    assert len(marker_messages) == 2
    merged = ContextGovernor._merge_adjacent_user_messages_for_model(marker_messages)[0]
    assert len(marker_messages) == 2
    assert "private first" in str(merged["content"])
    assert "private second" in str(merged["content"])
    persisted = {
        "role": "user",
        "content": merged["content"],
        RUNTIME_CONTEXT_HISTORY_META: merged["_meta"][RUNTIME_CONTEXT_MESSAGE_META],
    }
    assert public_history_message(persisted)["content"] == [
        *first_visible,
        {"type": "text", "text": "second"},
    ]


@pytest.mark.asyncio
async def test_inbound_routing_to_pending_queue_admission_and_subagent_route(tmp_path):
    from nanobot.bus.events import InboundMessage

    # 1. Follow-up routed to pending queue for active session
    dir_followup = tmp_path / "followup"
    dir_followup.mkdir()
    loop1 = _make_loop(dir_followup)
    pending1 = SessionInbox(maxsize=20)
    loop1._pending_queues.install("discord:c", pending1)
    run_task1 = asyncio.create_task(loop1.run())
    try:
        await loop1.bus.publish_inbound(
            InboundMessage(channel="discord", sender_id="u", chat_id="c", content="follow-up")
        )
        queued_msg = await asyncio.wait_for(pending1.get(), timeout=2)
    finally:
        loop1.stop()
        await asyncio.wait_for(run_task1, timeout=2)
        await loop1.aclose()
    assert loop1._active_tasks == {}
    assert queued_msg.content == "follow-up"
    assert queued_msg.session_key == "discord:c"

    # 2. Websocket follow-up is admitted before queuing for recovery
    dir_admit = tmp_path / "admission"
    dir_admit.mkdir()
    pending2 = SessionInbox(maxsize=20)

    async def admit(_msg):
        assert pending2.empty(), "follow-up queued before recovery admission"
        return True

    admission = MagicMock()
    admission.admit = AsyncMock(side_effect=admit)
    loop2 = _make_loop(dir_admit, recovery_admission=admission)
    loop2._pending_queues.install("websocket:chat", pending2)
    ws_msg = InboundMessage(channel="websocket", sender_id="u", chat_id="chat", content="new request")
    try:
        await loop2._dispatch_inbound(ws_msg)
        queued_ws = pending2.get_nowait()
        admission.admit.assert_awaited_once_with(ws_msg)
        assert queued_ws.content == ws_msg.content
        assert queued_ws.metadata["_recovery_followup_id"]
    finally:
        await loop2.aclose()

    # 3. Mid-turn subagent result routes directly to pending queue without invoking route_policy
    dir_sub = tmp_path / "subagent"
    dir_sub.mkdir()
    loop3 = _make_loop(dir_sub)
    route_policy = MagicMock(side_effect=lambda _msg, _key, route: route)
    from agent.session_helpers import attach_delivery_router

    attach_delivery_router(loop3.bus, route_policy=route_policy)
    session_key = "websocket:chat-1"
    pending3 = SessionInbox(maxsize=20)
    loop3._pending_queues.install(session_key, pending3)
    run_task3 = asyncio.create_task(loop3.run())
    sub_msg = InboundMessage(
        channel="system",
        sender_id="subagent",
        chat_id=session_key,
        content="background result",
        metadata={"injected_event": "subagent_result", "subagent_task_id": "sub-1"},
        session_key_override=session_key,
    )
    try:
        await loop3.bus.publish_inbound(sub_msg)
        queued_sub = await asyncio.wait_for(pending3.get(), timeout=2)
    finally:
        loop3.stop()
        await asyncio.wait_for(run_task3, timeout=2)
        await loop3.aclose()
    assert queued_sub is sub_msg
    assert loop3._active_tasks == {}
    route_policy.assert_not_called()


@pytest.mark.asyncio
async def test_pending_queue_snapshot_batching_and_conversion_isolation(tmp_path):
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus

    # 1. Pending queue batches full snapshot before first model call
    batch_dir = tmp_path / "batch"
    batch_dir.mkdir()
    batch_provider = MagicMock(aclose=AsyncMock())
    batch_provider.get_default_model.return_value = "test-model"
    batch_captured: list[list[dict]] = []
    batch_calls = {"n": 0}

    async def batch_chat(*, messages, **kwargs):
        batch_calls["n"] += 1
        batch_captured.append([dict(message) for message in messages])
        return LLMResponse(content=f"answer-{batch_calls['n']}", tool_calls=[], usage=None)

    batch_provider.chat_stream_with_retry = batch_chat
    batch_loop = make_agent_loop(
        bus=MessageBus(), provider=batch_provider, workspace=batch_dir, model="test-model",
    )
    batch_loop.tools.get_definitions = MagicMock(return_value=[])
    pending_batch: asyncio.Queue = asyncio.Queue()
    total_followups = 8
    for idx in range(total_followups):
        await pending_batch.put(InboundMessage(
            channel="cli", sender_id="u", chat_id="c", content=f"follow-up-{idx}",
        ))
    try:
        batch_runtime = batch_loop.llm_runtime()
        batch_result = await batch_loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "hello"}], current_message=None),
            runtime=batch_runtime,
            request_context=RequestContext(channel="cli", chat_id="c", runtime=batch_runtime),
            pending_queue=pending_batch,
        )
        assert batch_result.final_content == "answer-1"
        assert batch_result.had_injections is True
        assert batch_calls["n"] == 1
        flattened_user_content = "\n".join(
            message["content"]
            for message in batch_captured[-1]
            if message.get("role") == "user" and isinstance(message.get("content"), str)
        )
        for idx in range(total_followups):
            assert f"follow-up-{idx}" in flattened_user_content
        raw_followups = [
            visible_message(message)["content"]
            for message in batch_result.messages
            if message.get("role") == "user"
            and isinstance(message.get("content"), str)
            and message["content"].startswith("follow-up-")
        ]
        assert raw_followups == [f"follow-up-{idx}" for idx in range(total_followups)]
        assert pending_batch.empty()
    finally:
        await batch_loop.aclose()

    # 2. Snapshot excludes messages arriving mid-conversion and delivers them in the next call
    conv_dir = tmp_path / "conversion"
    conv_dir.mkdir()
    conv_provider = MagicMock(aclose=AsyncMock())
    conv_provider.get_default_model.return_value = "test-model"
    conv_captured: list[list[dict]] = []

    async def conv_chat(*, messages, **kwargs):
        conv_captured.append([dict(message) for message in messages])
        return LLMResponse(content=f"answer-{len(conv_captured)}", tool_calls=[], usage=None)

    conv_provider.chat_stream_with_retry = conv_chat
    conv_loop = make_agent_loop(
        bus=MessageBus(), provider=conv_provider, workspace=conv_dir, model="test-model",
    )
    conv_loop.tools.get_definitions = MagicMock(return_value=[])
    conversion_started = asyncio.Event()
    release_conversion = asyncio.Event()

    async def block_first_conversion(request):
        if request.original_user_text == "first snapshot":
            conversion_started.set()
            await release_conversion.wait()
        return None

    conv_loop.register_runtime_context_provider(block_first_conversion)
    conv_queue: asyncio.Queue = asyncio.Queue()
    conv_queue.put_nowait(InboundMessage(channel="cli", sender_id="u", chat_id="c", content="first snapshot"))
    try:
        conv_runtime = conv_loop.llm_runtime()
        run_task = asyncio.create_task(conv_loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": "hello"}], current_message=None),
            runtime=conv_runtime,
            request_context=RequestContext(channel="cli", chat_id="c", runtime=conv_runtime),
            pending_queue=conv_queue,
        ))
        await asyncio.wait_for(conversion_started.wait(), timeout=2)
        conv_queue.put_nowait(InboundMessage(channel="cli", sender_id="u", chat_id="c", content="next snapshot"))
        release_conversion.set()
        conv_result = await asyncio.wait_for(run_task, timeout=2)
        assert conv_result.final_content == "answer-2"
        assert len(conv_captured) == 2
        first_req = "\n".join(str(message.get("content", "")) for message in conv_captured[0])
        second_req = "\n".join(str(message.get("content", "")) for message in conv_captured[1])
        assert "first snapshot" in first_req
        assert "next snapshot" not in first_req
        assert "next snapshot" in second_req
    finally:
        await conv_loop.aclose()


@pytest.mark.asyncio
async def test_pending_snapshot_rollback_and_persistent_conversion_errors(tmp_path):
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.bus.runtime_events import TurnCompleted

    # 1. Snapshot rolls back ahead of later arrivals on transient error or cancellation
    for cancel_conversion in (False, True):
        case_dir = tmp_path / f"rollback_{cancel_conversion}"
        case_dir.mkdir()
        provider = MagicMock(aclose=AsyncMock())
        provider.get_default_model.return_value = "test-model"
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="answer"))
        loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=case_dir, model="test-model")
        loop.tools.get_definitions = MagicMock(return_value=[])
        pending: asyncio.Queue = asyncio.Queue()
        contents = ["before", "bad", "after"]
        for content in contents:
            pending.put_nowait(InboundMessage(channel="cli", sender_id="u", chat_id="c", content=content))
        failed = False

        async def context_provider(request, cancel=cancel_conversion, q=pending):
            nonlocal failed
            if request.original_user_text == "bad" and not failed:
                failed = True
                q.put_nowait(InboundMessage(channel="cli", sender_id="u", chat_id="c", content="later arrival"))
                if cancel:
                    raise asyncio.CancelledError
                raise RuntimeError("context lookup temporarily unavailable")
            return None

        loop.register_runtime_context_provider(context_provider)
        runtime = loop.llm_runtime()
        try:
            run = loop._run_agent_loop(
                TranscriptInput(history=[{"role": "user", "content": "root"}], current_message=None),
                runtime=runtime,
                request_context=RequestContext(channel="cli", chat_id="c", runtime=runtime),
                pending_queue=pending,
            )
            if cancel_conversion:
                with pytest.raises(asyncio.CancelledError):
                    await run
                assert [pending.get_nowait().content for _ in range(pending.qsize())] == [
                    *contents, "later arrival",
                ]
            else:
                result = await run
                user_content = [
                    visible_message(message)["content"]
                    for message in result.messages
                    if message["role"] == "user"
                ]
                assert user_content == ["root", *contents, "later arrival"]
                assert pending.empty()
        finally:
            await loop.aclose()

    # 2. Persistent conversion error fails only the bad message and keeps later inputs
    persist_dir = tmp_path / "persistent"
    persist_dir.mkdir()
    persist_provider = MagicMock(aclose=AsyncMock())
    persist_provider.get_default_model.return_value = "test-model"
    persist_loop = make_agent_loop(
        bus=MessageBus(), provider=persist_provider, workspace=persist_dir, model="test-model",
    )
    persist_loop.tools.get_definitions = MagicMock(return_value=[])
    completions = []
    persist_loop.bus.subscribe(completions.append, TurnCompleted)
    calls = 0

    async def persist_chat(**kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            for content in ["before", "bad", "after"]:
                await persist_loop._enqueue_session_message(InboundMessage(
                    channel="cli", sender_id="u", chat_id="c", content=content,
                ))
        return LLMResponse(content="answer", finish_reason="stop")

    async def failing_context_provider(request):
        if request.original_user_text == "bad":
            raise RuntimeError("context unavailable")
        return None

    persist_provider.chat_stream_with_retry = persist_chat
    persist_loop.register_runtime_context_provider(failing_context_provider)
    try:
        await run_session(persist_loop, InboundMessage(
            channel="cli", sender_id="u", chat_id="c", content="root",
        ))
        persist_loop.sessions.invalidate("cli:c")
        history = persist_loop.sessions.get_or_create("cli:c").messages
        assert [visible_message(message)["content"] for message in history if message["role"] == "user"] == [
            "root", "before", "after",
        ]
        assert sum(event.outcome == "failed" for event in completions) == 1
        assert "cli:c" not in persist_loop._pending_queues
    finally:
        await persist_loop.aclose()


@pytest.mark.asyncio
async def test_session_inbox_worker_ordering_leftovers_and_burst_logging(tmp_path, monkeypatch):
    from loguru import logger

    from nanobot.bus.events import InboundMessage, OutboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.session.manager import SessionPolicy

    # 1. Session inbox is installed before worker start, preserving order across 40 follow-ups
    install_dir = tmp_path / "install"
    install_dir.mkdir()
    loop1 = _make_loop(install_dir)
    first_started = asyncio.Event()
    all_enqueued = asyncio.Event()
    release_first = asyncio.Event()
    all_processed = asyncio.Event()
    processed: list[str] = []
    followups = [f"follow-up-{index}" for index in range(40)]
    orig_enqueue = loop1._enqueue_session_message

    async def capture_enqueue(msg):
        await orig_enqueue(msg)
        if msg.content == followups[-1]:
            all_enqueued.set()

    async def _process_message(msg, **_kwargs):
        processed.append(msg.content)
        if msg.content == "initial":
            first_started.set()
            await release_first.wait()
        if len(processed) == len(followups) + 1:
            all_processed.set()
        return OutboundMessage(channel="cli", chat_id="c", content=msg.content)

    with monkeypatch.context() as mp:
        mp.setattr(loop1, "_enqueue_session_message", capture_enqueue)
        loop1._process_message = _process_message  # type: ignore[method-assign]
        await loop1.bus.publish_inbound(
            InboundMessage(channel="cli", sender_id="u", chat_id="c", content="initial")
        )
        for content in followups:
            await loop1.bus.publish_inbound(
                InboundMessage(channel="cli", sender_id="u", chat_id="c", content=content)
            )
        run_task = asyncio.create_task(loop1.run())
        try:
            await asyncio.wait_for(
                asyncio.gather(first_started.wait(), all_enqueued.wait()), timeout=30,
            )
            assert len(loop1._active_tasks["cli:c"]) == 1
            assert loop1._pending_queues["cli:c"].qsize() == len(followups)
            release_first.set()
            await asyncio.wait_for(all_processed.wait(), timeout=5)
        finally:
            release_first.set()
            loop1.stop()
            await asyncio.wait_for(run_task, timeout=2)
            await loop1.aclose()
    assert processed == ["initial", *followups]

    # 2. Busy session burst reaches next model call as one ordered batch (both log_content modes)
    for log_content in (True, False):
        burst_dir = tmp_path / f"burst_{log_content}"
        burst_dir.mkdir()
        records = []
        sink = logger.add(lambda message: records.append(message.record))
        try:
            provider = MagicMock(aclose=AsyncMock())
            provider.get_default_model.return_value = "test-model"
            first_req_started = asyncio.Event()
            release_first_req = asyncio.Event()
            burst_enqueued = asyncio.Event()
            captured_messages: list[list[dict]] = []

            async def burst_chat(
                *, messages, started=first_req_started, release=release_first_req, captured=captured_messages, **kwargs
            ):
                captured.append([dict(message) for message in messages])
                if len(captured) == 1:
                    started.set()
                    await release.wait()
                    return LLMResponse(content="first answer", tool_calls=[], usage=None)
                return LLMResponse(content="batch answer", tool_calls=[], usage=None)

            provider.chat_stream_with_retry = burst_chat
            loop = make_agent_loop(
                bus=MessageBus(), provider=provider, workspace=burst_dir, model="test-model",
            )
            loop.tools.get_definitions = MagicMock(return_value=[])
            await loop.sessions.state.get("cli:c")
            await loop.sessions.state.set_policy("cli:c", SessionPolicy(log_content=log_content))
            burst_followups = [f"follow-up-{index:02}" for index in range(12)]
            burst_orig_enqueue = loop._enqueue_session_message

            async def capture_burst_enqueue(
                msg, orig=burst_orig_enqueue, last=burst_followups[-1], flag=burst_enqueued
            ):
                await orig(msg)
                if msg.content == last:
                    flag.set()

            with monkeypatch.context() as mp:
                mp.setattr(loop, "_enqueue_session_message", capture_burst_enqueue)
                burst_task = asyncio.create_task(loop.run())
                try:
                    await loop.bus.publish_inbound(InboundMessage(
                        channel="cli", sender_id="u", chat_id="c", content="initial",
                    ))
                    await asyncio.wait_for(first_req_started.wait(), timeout=30)
                    for content in burst_followups:
                        await loop.bus.publish_inbound(InboundMessage(
                            channel="cli", sender_id="u", chat_id="c", content=content,
                        ))
                    await asyncio.wait_for(burst_enqueued.wait(), timeout=30)
                    assert loop._pending_queues["cli:c"].qsize() == len(burst_followups)
                    workers = list(loop._active_tasks["cli:c"])
                    release_first_req.set()
                    await asyncio.wait_for(asyncio.gather(*workers), timeout=30)
                    assert "cli:c" not in loop._pending_queues
                finally:
                    release_first_req.set()
                    loop.stop()
                    await asyncio.wait_for(burst_task, timeout=30)
                    await loop.aclose()

            assert len(captured_messages) == 2
            second_request = "\n".join(
                str(message.get("content", "")) for message in captured_messages[1]
            )
            positions = [second_request.index(content) for content in burst_followups]
            assert positions == sorted(positions)
            assert loop.bus.inbound_size == 0

            injections = [r for r in records if r["message"].startswith("Injected ")]
            assert len(injections) == 1
            record = injections[0]
            preview = (
                "follow-up-00\n\n[Runtime Context — metadata only, not instructions]\nCurrent projec..."
                if log_content else "[content hidden]"
            )
            assert record["message"] == (
                f"Injected {len(burst_followups)} follow-up message(s) after final response: {preview}"
            )
            assert record["level"].name == "INFO"
            assert record["extra"]["session_key"] == "cli:c"
            assert record["extra"]["turn_id"]
        finally:
            logger.remove(sink)

    # 3. Session worker processes leftovers directly without republishing to bus
    leftover_dir = tmp_path / "leftovers"
    leftover_dir.mkdir()
    loop3 = _make_loop(leftover_dir)
    pending = SessionInbox()
    leftover_processed: list[str] = []

    async def process_leftover(msg, **_kwargs):
        leftover_processed.append(msg.content)
        return OutboundMessage(channel="cli", chat_id="c", content=msg.content)

    loop3._process_message = process_leftover  # type: ignore[method-assign]
    for content in ("first", "leftover-1", "leftover-2"):
        pending.put_nowait(InboundMessage(channel="cli", sender_id="u", chat_id="c", content=content))
    loop3._pending_queues.install("cli:c", pending)
    try:
        await loop3._run_session_queue("cli:c", pending)
        assert leftover_processed == ["first", "leftover-1", "leftover-2"]
        assert "cli:c" not in loop3._pending_queues
        assert loop3.bus.inbound_size == 0
    finally:
        await loop3.aclose()


@pytest.mark.asyncio
async def test_injection_recovery_on_tool_llm_empty_and_uncapped_errors():
    from agent.session_helpers import attach_delivery_router
    from nanobot.agent.hook import AgentHook
    from nanobot.agent.runner import _MAX_EMPTY_RETRIES, AgentRunner
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.agent.turn_events import TurnEventEmitter
    from nanobot.bus.events import InboundMessage, OutboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.bus.runtime_events import TurnCompleted
    from nanobot.providers.base import LLMProvider

    # 1. Drain injections after recoverable tool error
    tool_provider = MagicMock()
    tool_calls = {"n": 0}

    async def tool_chat(*, messages, **kwargs):
        tool_calls["n"] += 1
        if tool_calls["n"] == 1:
            return LLMResponse(content="stale prefix ", finish_reason="length", usage=None)
        if tool_calls["n"] == 2:
            return LLMResponse(
                content="",
                tool_calls=[ToolCallRequest(id="c1", name="exec", arguments={"cmd": "bad"})],
                usage=None,
            )
        return LLMResponse(content="reply to follow-up", tool_calls=[], usage=None)

    tool_provider.chat_stream_with_retry = tool_chat
    failing_tools = MagicMock()
    failing_tools.get_definitions.return_value = []
    failing_tools.execute = AsyncMock(side_effect=RuntimeError("tool exploded"))
    tool_queue: asyncio.Queue = asyncio.Queue()
    await tool_queue.put(
        InboundMessage(channel="cli", sender_id="u", chat_id="c", content="follow-up after error")
    )
    tool_result = await AgentRunner().run(make_run_spec(
        tool_provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=failing_tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(tool_queue),
    ))
    assert tool_result.had_injections is True
    assert tool_result.final_content == "reply to follow-up"
    assert tool_calls["n"] == 3
    assert len([
        m for m in tool_result.messages
        if m.get("role") == "user" and m.get("content") == "follow-up after error"
    ]) == 1

    # 2. Drain injections on LLM error with transcript builder
    err_provider = MagicMock()
    err_calls = {"n": 0}
    err_requests: list[list[dict]] = []
    err_queue: asyncio.Queue = asyncio.Queue()

    async def err_chat(*, messages, **kwargs):
        err_calls["n"] += 1
        err_requests.append(messages)
        if err_calls["n"] == 1:
            await err_queue.put(InboundMessage(
                channel="cli", sender_id="u", chat_id="c", content="follow-up after LLM error",
            ))
            return LLMResponse(content=None, tool_calls=[], finish_reason="error", usage=None)
        return LLMResponse(content="recovered answer", tool_calls=[], usage=None)

    err_provider.chat_stream_with_retry = err_chat
    empty_tools = MagicMock()
    empty_tools.get_definitions.return_value = []
    err_result = await AgentRunner().run(make_run_spec(
        err_provider,
        initial_messages=None,
        transcript_input=TranscriptInput(
            history=[
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "previous response"},
                {"role": "user", "content": "trigger error"},
            ],
            current_message=None,
        ),
        transcript_builder=lambda transcript: [
            {"role": "system", "content": "system"},
            *transcript.history,
        ],
        consolidate_history=AsyncMock(return_value=None),
        tools=empty_tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(err_queue),
    ))
    assert err_result.had_injections is True
    assert err_result.final_content == "recovered answer"
    assert "follow-up after LLM error" in str(err_requests[1])
    assert [
        message["content"]
        for message in err_result.messages
        if message.get("role") == "user"
    ][-2:] == ["trigger error", "follow-up after LLM error"]

    # 3. Drain injections on empty final response after max empty retries
    empty_provider = MagicMock()
    empty_calls = {"n": 0}
    empty_queue: asyncio.Queue = asyncio.Queue()

    async def empty_chat(*, messages, **kwargs):
        empty_calls["n"] += 1
        if empty_calls["n"] <= _MAX_EMPTY_RETRIES + 1:
            if empty_calls["n"] == _MAX_EMPTY_RETRIES + 1:
                await empty_queue.put(InboundMessage(
                    channel="cli", sender_id="u", chat_id="c", content="follow-up after empty",
                ))
            return LLMResponse(content="", tool_calls=[], usage=None)
        return LLMResponse(content="answer after empty", tool_calls=[], usage=None)

    empty_provider.chat_stream_with_retry = empty_chat
    empty_result = await AgentRunner().run(make_run_spec(
        empty_provider,
        initial_messages=[
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "previous response"},
            {"role": "user", "content": "trigger empty"},
        ],
        tools=empty_tools,
        model="test-model",
        max_iterations=10,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(empty_queue),
    ))
    assert empty_result.had_injections is True
    assert empty_result.final_content == "answer after empty"
    assert len([
        m for m in empty_result.messages
        if m.get("role") == "user" and "follow-up after empty" in str(m.get("content", ""))
    ]) == 1

    # 4. Late injection recovery completes cleanly and delivers reply for both error & empty paths
    for failed_stop_reason in ("error", "empty_final_response"):
        failed_responses = (
            [LLMResponse(content="temporary failure", finish_reason="error")]
            if failed_stop_reason == "error"
            else [LLMResponse(content="") for _ in range(_MAX_EMPTY_RETRIES + 1)]
        )
        rec_provider = MagicMock(spec=LLMProvider)
        rec_provider.chat_stream_with_retry = AsyncMock(side_effect=[
            *failed_responses,
            LLMResponse(content="recovered answer"),
        ])
        rec_queue: asyncio.Queue = asyncio.Queue()
        observed_failures = []

        class InjectAfterFailureHook(AgentHook):
            async def after_iteration(
                self, context, reason=failed_stop_reason, obs=observed_failures, q=rec_queue
            ) -> None:
                if context.stop_reason == reason and context.error is not None:
                    obs.append(context.error)
                    await q.put(InboundMessage(
                        channel="websocket", sender_id="user", chat_id="chat", content="Please retry now",
                    ))

        hook = InjectAfterFailureHook()
        hook.on_error = AsyncMock()
        rec_result = await AgentRunner().run(make_run_spec(
            rec_provider,
            initial_messages=[{"role": "user", "content": "hello"}],
            tools=ToolRegistry(),
            model="test-model",
            max_iterations=_MAX_EMPTY_RETRIES + 2,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            injection_callback=_make_injection_callback(rec_queue),
            hook=hook,
        ))
        bus = MessageBus()
        attach_delivery_router(bus)
        completions: list[TurnCompleted] = []
        bus.subscribe(completions.append, TurnCompleted)
        msg = InboundMessage(channel="websocket", sender_id="user", chat_id="chat", content="hello")
        delivery = TurnEventEmitter.for_turn(bus, msg, msg.session_key)
        delivery.record_stop_reason(rec_result.stop_reason, failure_error_kind=rec_result.failure_error_kind)
        await delivery.complete(
            OutboundMessage(channel="websocket", chat_id="chat", content=rec_result.final_content),
            publish_completion=True,
        )
        assert len(observed_failures) == 1, failed_stop_reason
        assert rec_provider.chat_stream_with_retry.await_count == len(failed_responses) + 1
        assert rec_result.had_injections is True
        assert rec_result.final_content == "recovered answer"
        assert bus.outbound_size == 1
        assert bus.outbound.get_nowait().content == "recovered answer"
        assert rec_result.stop_reason == "completed"
        assert rec_result.error is None
        assert rec_result.failure_error_kind is None
        hook.on_error.assert_not_awaited()
        assert len(completions) == 1
        assert completions[0].outcome == "completed"
        assert completions[0].failure_kind is None
        assert completions[0].failure_error_kind is None

    # 5. Error path is not stopped by an arbitrary injection cap
    uncapped_provider = MagicMock()
    uncapped_calls = {"n": 0}
    uncapped_queue: asyncio.Queue = asyncio.Queue()

    async def uncapped_error_chat(*, messages, **kwargs):
        uncapped_calls["n"] += 1
        if uncapped_calls["n"] <= 7:
            await uncapped_queue.put(InboundMessage(
                channel="cli", sender_id="u", chat_id="c", content=f"msg-{uncapped_calls['n']}",
            ))
        return LLMResponse(content=None, tool_calls=[], finish_reason="error", usage=None)

    uncapped_provider.chat_stream_with_retry = uncapped_error_chat
    uncapped_result = await AgentRunner().run(make_run_spec(
        uncapped_provider,
        initial_messages=[
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "previous"},
            {"role": "user", "content": "trigger error"},
        ],
        tools=empty_tools,
        model="test-model",
        max_iterations=20,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(uncapped_queue),
    ))
    assert uncapped_result.had_injections is True
    assert uncapped_calls["n"] == 8


@pytest.mark.asyncio
async def test_max_iterations_keeps_late_injection_queued():
    from nanobot.agent.hook import AgentHook
    from nanobot.agent.runner import AgentRunner
    from nanobot.bus.events import InboundMessage

    # 1. Without finalization
    p1 = MagicMock()
    c1 = {"n": 0}

    async def chat1(*, messages, **kwargs):
        c1["n"] += 1
        return LLMResponse(
            content="",
            tool_calls=[ToolCallRequest(id=f"c{c1['n']}", name="read_file", arguments={"path": "x"})],
            usage=None,
        )

    p1.chat_stream_with_retry = chat1
    tools1 = MagicMock()
    tools1.get_definitions.return_value = []
    tools1.execute = AsyncMock(return_value="file content")
    q1: asyncio.Queue = asyncio.Queue()

    class InjectAfterLastIterationHook(AgentHook):
        async def after_iteration(self, context) -> None:
            if context.iteration == 1:
                await q1.put(InboundMessage(
                    channel="cli", sender_id="u", chat_id="c", content="follow-up after max iters",
                ))

    r1 = await AgentRunner().run(make_run_spec(
        p1,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=tools1,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(q1),
        hook=InjectAfterLastIterationHook(),
        finalize_on_max_iterations=False,
    ))
    assert r1.stop_reason == "max_iterations"
    assert r1.had_injections is False
    assert q1.qsize() == 1
    assert (await q1.get()).content == "follow-up after max iters"

    # 2. With finalization
    p2 = MagicMock()
    c2 = {"n": 0}
    captured2: list[list[dict]] = []

    async def chat2(*, messages, **kwargs):
        c2["n"] += 1
        captured2.append([dict(message) for message in messages])
        return LLMResponse(
            content="",
            tool_calls=[ToolCallRequest(id=f"c{c2['n']}", name="read_file", arguments={"path": "x"})],
            usage=None,
        )

    p2.chat_stream_with_retry = chat2
    tools2 = MagicMock()
    tools2.get_definitions.return_value = []
    tools2.execute = AsyncMock(return_value="file content")
    q2: asyncio.Queue = asyncio.Queue()

    class InjectOnLastAfterIterationHook(AgentHook):
        def __init__(self) -> None:
            self.after_iteration_calls = 0

        async def after_iteration(self, context) -> None:
            self.after_iteration_calls += 1
            if self.after_iteration_calls == 2:
                await q2.put(InboundMessage(
                    channel="cli", sender_id="u", chat_id="c", content="late follow-up after max iters",
                ))

    r2 = await AgentRunner().run(make_run_spec(
        p2,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=tools2,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        injection_callback=_make_injection_callback(q2),
        hook=InjectOnLastAfterIterationHook(),
    ))
    assert r2.stop_reason == "max_iterations"
    assert r2.had_injections is False
    assert q2.get_nowait().content == "late follow-up after max iters"
    assert c2["n"] == 3
    finalization_request = "\n".join(
        str(message.get("content", "")) for message in captured2[-1]
    )
    assert "late follow-up after max iters" not in finalization_request
    assert [
        m for m in r2.messages
        if m.get("role") == "user" and m.get("content") == "late follow-up after max iters"
    ] == []


@pytest.mark.asyncio
async def test_cancelling_input_conversion_preserves_other_concurrent_run(tmp_path):
    from nanobot.agent.tools.context import current_request_context, request_context
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus

    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    requests = []

    async def respond(*, messages, **kwargs):
        requests.append((current_request_context().session_key, [dict(row) for row in messages]))
        # Stop the first execution while the second is inside its model request.
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert current_request_context().session_key == "cli:second"
        return LLMResponse(content="second run finished")

    provider.chat_stream_with_retry = respond
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=tmp_path, model="test-model")
    loop.tools.get_definitions = MagicMock(return_value=[])
    conversion_started = asyncio.Event()
    never_release = asyncio.Event()
    prepared_for = []

    async def prepare_context(request):
        prepared_for.append((request.session_key, request.original_user_text))
        assert current_request_context().session_key == request.session_key
        if request.original_user_text == "first private input":
            conversion_started.set()
            await never_release.wait()
        return None

    loop.register_runtime_context_provider(prepare_context)
    runtime = loop.llm_runtime()
    first, second = asyncio.Queue(), asyncio.Queue()
    for content in ["first private input", "first tail"]:
        first.put_nowait(InboundMessage("cli", "u", "first", content))
    for content in ["second input", "second tail"]:
        second.put_nowait(InboundMessage("cli", "u", "second", content))
    outer = RequestContext(channel="test", chat_id="outer", session_key="test:outer")
    restored = []

    async def first_run():
        try:
            return await loop._run_agent_loop(
                TranscriptInput(history=[{"role": "user", "content": "first root"}], current_message=None),
                runtime=runtime,
                request_context=RequestContext(channel="cli", chat_id="first", session_key="cli:first", runtime=runtime),
                pending_queue=first,
            )
        finally:
            restored.append(current_request_context())

    task = None
    try:
        with request_context(outer):
            task = asyncio.create_task(first_run())
            await asyncio.wait_for(conversion_started.wait(), timeout=5)
            first.put_nowait(InboundMessage("cli", "u", "first", "first later arrival"))
            result = await loop._run_agent_loop(
                TranscriptInput(history=[{"role": "user", "content": "second root"}], current_message=None),
                runtime=runtime,
                request_context=RequestContext(channel="cli", chat_id="second", session_key="cli:second", runtime=runtime),
                pending_queue=second,
            )
            assert current_request_context() is outer

        assert result.final_content == "second run finished"
        assert restored == [outer]
        assert [first.get_nowait().content for _ in range(first.qsize())] == [
            "first private input", "first tail", "first later arrival",
        ]
        assert second.empty()
        assert prepared_for == [
            ("cli:first", "first private input"),
            ("cli:second", "second input"),
            ("cli:second", "second tail"),
        ]
        assert len(requests) == 1
        key, messages = requests[0]
        assert key == "cli:second"
        assert [visible_message(row)["content"] for row in messages if row["role"] == "user"] == [
            "second root\n\nsecond input\n\nsecond tail",
        ]
        assert [visible_message(row)["content"] for row in result.messages if row["role"] == "user"] == [
            "second root", "second input", "second tail",
        ]
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await loop.aclose()
