from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.context import TranscriptInput
from nanobot.agent.context_governance import ContextWindowExceededError
from nanobot.config.schema import AgentDefaults
from nanobot.events import EventSink, ModelRequestEvent, RetryWaitEvent
from nanobot.providers.base import (
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderCallContext,
    ProviderConversationState,
    ToolCallRequest,
)

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


def _make_usage_spec(provider, tools):
    return make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    )


async def test_transcript_initialization_and_usage_estimation(monkeypatch) -> None:
    from nanobot.agent.runner import AgentRunner

    def _usage_state(spec, messages, tool_definitions):
        _, compaction = AgentRunner._initial_transcript_and_compaction(spec)
        state = MagicMock()
        state.messages = messages
        state.tool_definitions = tool_definitions
        state.compaction = compaction
        return state

    # 1. Initial transcript built from structured TranscriptInput
    provider = MagicMock(spec=LLMProvider)
    transcript_input = TranscriptInput(
        history=[{"role": "user", "content": "earlier"}],
        current_message="fresh",
    )
    expected = [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "earlier"},
        {"role": "user", "content": "fresh"},
    ]
    transcript_builder = MagicMock(return_value=expected)
    spec = make_run_spec(
        provider,
        initial_messages=None,
        transcript_input=transcript_input,
        transcript_builder=transcript_builder,
        tools=MagicMock(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    )
    messages, compaction = AgentRunner._initial_transcript_and_compaction(spec)
    assert messages == expected
    assert compaction is not None and compaction.raw_messages == expected
    transcript_builder.assert_called_once_with(transcript_input)

    # 2. Reported zero replaced with estimate for content response
    tools = MagicMock()
    tools.get_definitions.return_value = []
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.agent.runner.estimate_prompt_tokens_chain",
            lambda provider, model, messages, definitions: (12, "test"),
        )
        mp.setattr("nanobot.agent.runner.estimate_message_tokens", lambda message: 7)
        response = LLMResponse(
            content="answer",
            usage=LLMUsage.reported(input_tokens=0, output_tokens=0),
            generation_ms=25,
            ttft_ms=5,
        )
        usage_spec = _make_usage_spec(provider, tools)
        usage = await AgentRunner()._record_request_usage(
            usage_spec,
            _usage_state(usage_spec, [{"role": "user", "content": "hello"}], tools.get_definitions()),
            response,
        )
    assert usage == LLMUsage.estimated(input_tokens=12, output_tokens=7).with_timing(
        generation_ms=25, ttft_ms=5,
    )
    assert usage.source == "estimated" and usage.total_tokens == 19

    # 3. Reported zero counts tool_call output
    captured_message: dict = {}
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.agent.runner.estimate_prompt_tokens_chain",
            lambda provider, model, messages, definitions: (13, "test"),
        )

        def estimate_output(message):
            captured_message.update(message)
            return 9

        mp.setattr("nanobot.agent.runner.estimate_message_tokens", estimate_output)
        response = LLMResponse(
            content=None,
            tool_calls=[ToolCallRequest(id="call_1", name="lookup", arguments={"query": "nanobot"})],
            finish_reason="tool_calls",
            usage=LLMUsage.reported(input_tokens=0, output_tokens=0),
        )
        usage_spec = _make_usage_spec(provider, tools)
        usage = await AgentRunner()._record_request_usage(
            usage_spec,
            _usage_state(usage_spec, [{"role": "user", "content": "hello"}], tools.get_definitions()),
            response,
        )
    assert usage == LLMUsage.estimated(input_tokens=13, output_tokens=9)
    assert usage.total_tokens == 22
    assert captured_message["tool_calls"][0]["function"]["name"] == "lookup"

    # 4. Error responses count requests without estimating tokens
    for provider_usage in (None, LLMUsage.reported(input_tokens=0, output_tokens=0)):
        estimate = MagicMock()
        runner = AgentRunner()
        with monkeypatch.context() as mp:
            mp.setattr(runner, "_estimate_response_usage", estimate)
            usage_spec = _make_usage_spec(provider, tools)
            usage = await runner._record_request_usage(
                usage_spec,
                _usage_state(usage_spec, [{"role": "user", "content": "hello"}], tools.get_definitions()),
                LLMResponse(content="upstream failed", finish_reason="error", usage=provider_usage),
            )
        assert usage is not None
        assert usage.total_tokens == 0
        assert usage.request_count == 1
        assert usage.context_tokens is None
        aggregate = LLMUsage.reported(input_tokens=12, output_tokens=3) + usage
        assert aggregate.context_tokens == 12
        assert aggregate.request_count == 2
        estimate.assert_not_called()

    # 5. Positive reported total is trusted without estimation
    estimate = MagicMock()
    runner = AgentRunner()
    with monkeypatch.context() as mp:
        mp.setattr(runner, "_estimate_response_usage", estimate)
        usage_spec = _make_usage_spec(provider, tools)
        usage = await runner._record_request_usage(
            usage_spec,
            _usage_state(usage_spec, [{"role": "user", "content": "hello"}], tools.get_definitions()),
            LLMResponse(
                content="answer",
                usage=LLMUsage.reported(input_tokens=15, output_tokens=18, total_tokens=175),
                generation_ms=30,
                ttft_ms=6,
            ),
        )
    assert usage is not None
    assert usage.source == "reported"
    assert (usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.reported_tokens) == (15, 18, 175, 175)
    assert (usage.generation_ms, usage.ttft_ms) == (30, 6)
    estimate.assert_not_called()


@pytest.mark.asyncio
async def test_runner_reasoning_tool_markers_usage_and_provider_options():
    from nanobot.agent.runner import AgentRunner

    # 1. Preserves reasoning fields, thinking_blocks, tool results, and accumulates cache-read usage
    provider = MagicMock(spec=LLMProvider)
    captured_second_call: list[dict] = []
    call_count = {"n": 0}

    async def chat_reasoning(*, messages, **kwargs):
        call_count["n"] += 1
        if call_count["n"] == 1:
            return LLMResponse(
                content="thinking",
                tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
                reasoning_content="hidden reasoning",
                thinking_blocks=[{"type": "thinking", "thinking": "step"}],
                usage=LLMUsage.reported(input_tokens=100, output_tokens=10, cache_read_tokens=80),
            )
        captured_second_call[:] = messages
        return LLMResponse(
            content="done",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=200, output_tokens=20, cache_read_tokens=150),
        )

    provider.chat_stream_with_retry = chat_reasoning
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(return_value="tool result")

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "system", "content": "system"}, {"role": "user", "content": "do task"}],
        tools=tools,
        model="test-model",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert result.final_content == "done"
    assert result.tools_used == ["list_dir"]
    assert result.tool_events == [{"name": "list_dir", "status": "ok", "detail": "tool result"}]
    assistant_messages = [
        msg for msg in captured_second_call if msg.get("role") == "assistant" and msg.get("tool_calls")
    ]
    assert len(assistant_messages) == 1
    assert assistant_messages[0]["reasoning_content"] == "hidden reasoning"
    assert assistant_messages[0]["thinking_blocks"] == [{"type": "thinking", "thinking": "step"}]
    assert any(msg.get("role") == "tool" and msg.get("content") == "tool result" for msg in captured_second_call)
    assert result.usage is not None
    assert (result.usage.input_tokens, result.usage.output_tokens, result.usage.cache_read_tokens) == (300, 30, 230)
    assert result.usage.context_tokens == 200 and result.usage.request_count == 2
    assert [(item.input_tokens, item.cache_read_tokens) for item in result.round_usages] == [
        (100, 80), (200, 150),
    ]

    # 2. Empty tool result replaced with no-output marker
    empty_provider = MagicMock(spec=LLMProvider)
    captured_empty_call: list[dict] = []
    e_count = {"n": 0}

    async def chat_empty(*, messages, **kwargs):
        e_count["n"] += 1
        if e_count["n"] == 1:
            return LLMResponse(
                content="working",
                tool_calls=[ToolCallRequest(id="call_1", name="noop", arguments={})],
                usage=None,
            )
        captured_empty_call[:] = messages
        return LLMResponse(content="done", tool_calls=[], usage=None)

    empty_provider.chat_stream_with_retry = chat_empty
    e_tools = MagicMock()
    e_tools.get_definitions.return_value = []
    e_tools.execute = AsyncMock(return_value="")
    e_res = await AgentRunner().run(make_run_spec(
        empty_provider,
        initial_messages=[{"role": "user", "content": "do task"}],
        tools=e_tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert e_res.final_content == "done"
    tool_msg = next(msg for msg in captured_empty_call if msg.get("role") == "tool")
    assert tool_msg["content"] == "(noop completed with no output)"

    # 3. Retry notifications carried in provider_context.events and generation settings forwarded
    captured_opts: dict = {}

    async def chat_opts(**kwargs):
        captured_opts.update(kwargs)
        return LLMResponse(content="done", tool_calls=[], usage=None)

    opt_provider = MagicMock(spec=LLMProvider)
    opt_provider.chat_stream_with_retry = chat_opts
    opt_tools = MagicMock()
    opt_tools.get_definitions.return_value = []
    retry_wait_cb = AsyncMock()

    await AgentRunner().run(make_run_spec(
        opt_provider,
        initial_messages=[{"role": "system", "content": "system"}, {"role": "user", "content": "hi"}],
        tools=opt_tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        events=EventSink(retry_wait_cb),
        temperature=0.3,
        max_tokens=8192,
        reasoning_effort="high",
    ))
    assert "on_retry_wait" not in captured_opts
    event = RetryWaitEvent("waiting")
    await captured_opts["provider_context"].events.emit(event)
    retry_wait_cb.assert_any_await(event)
    assert captured_opts["temperature"] == 0.3
    assert captured_opts["max_tokens"] == 8192
    assert captured_opts["reasoning_effort"] == "high"


@pytest.mark.asyncio
async def test_runner_provider_state_replay_checkpoints_and_error_handling():
    from nanobot.agent.runner import AgentRunner

    # 1. Replays provider_state without chat projection duplicates and checkpoints each phase
    provider = MagicMock(spec=LLMProvider)
    provider.can_resume_conversation_state.return_value = True
    provider.supports_native_compaction.return_value = False
    captured_second_kwargs: dict = {}
    checkpoints: list[dict] = []
    calls = 0

    first_state = ProviderConversationState(
        kind="openai_responses", provider="openai:test", model="gpt-5.6", version=1,
        payload={"items": [{"type": "reasoning", "encrypted_content": "opaque"}]},
    )
    second_state = ProviderConversationState(
        kind="openai_responses", provider="openai:test", model="gpt-5.6", version=1,
        payload={"items": [{"type": "message", "role": "assistant"}]},
    )

    async def chat_replay(**kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            pc = kwargs["provider_context"]
            assert isinstance(pc, ProviderCallContext) and pc.conversation_state is None
            return LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call_1|fc_1", name="list_dir", arguments={"path": "."})],
                provider_state=first_state,
            )
        captured_second_kwargs.update(kwargs)
        return LLMResponse(content="done", provider_state=second_state)

    provider.chat_stream_with_retry = chat_replay
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(return_value="tool result")

    async def record_cp(payload: dict) -> None:
        checkpoints.append(payload)

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "system", "content": "system"}, {"role": "user", "content": "do task"}],
        tools=tools,
        model="gpt-5.6",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        checkpoint_callback=record_cp,
    ))
    pc = captured_second_kwargs["provider_context"]
    assert isinstance(pc, ProviderCallContext) and pc.conversation_state is not None
    assert pc.conversation_state.payload == first_state.payload
    expected_tool = [{"role": "tool", "tool_call_id": "call_1|fc_1", "name": "list_dir", "content": "tool result"}]
    assert pc.conversation_state.pending_messages == expected_tool
    assert not any(m.get("role") == "assistant" for m in pc.conversation_state.pending_messages)
    assert result.provider_state is not None
    assert result.provider_state.payload == second_state.payload
    assert result.provider_state.pending_messages == []
    assert checkpoints[0]["phase"] == "awaiting_tools" and "provider_state" not in checkpoints[0]
    assert checkpoints[1]["phase"] == "tools_completed"
    assert checkpoints[1]["provider_state"].pending_messages == expected_tool
    assert checkpoints[2]["phase"] == "final_response"
    assert checkpoints[2]["provider_state"].payload == second_state.payload

    # 2. Preserves tool result checkpoint before rejecting unfit follow-up with ContextWindowExceededError
    unfit_provider = MagicMock(spec=LLMProvider)
    unfit_provider.can_resume_conversation_state.return_value = True
    u_calls = 0
    u_cps: list[dict] = []

    async def chat_unfit(**kwargs):
        nonlocal u_calls
        u_calls += 1
        if u_calls == 1:
            return LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call_1", name="read_file", arguments={"path": "large.txt"})],
                provider_state=first_state,
            )
        return LLMResponse(content="done")

    unfit_provider.chat_stream_with_retry = chat_unfit
    u_tools = MagicMock()
    u_tools.get_definitions.return_value = []
    u_tools.execute = AsyncMock(return_value="x" * 5_000)

    async def record_u_cp(payload: dict) -> None:
        u_cps.append(payload)

    with pytest.raises(ContextWindowExceededError):
        await AgentRunner().run(make_run_spec(
            unfit_provider,
            initial_messages=[{"role": "system", "content": "system"}, {"role": "user", "content": "read the file"}],
            tools=u_tools,
            model="gpt-5.6",
            context_window_tokens=2_224,
            max_tokens=1_000,
            max_iterations=3,
            max_tool_result_chars=10_000,
            checkpoint_callback=record_u_cp,
        ))
    assert u_calls == 1
    completed_cp = next(cp for cp in u_cps if cp["phase"] == "tools_completed")
    assert completed_cp["provider_state"].pending_messages == [{
        "role": "tool", "tool_call_id": "call_1", "name": "read_file", "content": "x" * 5_000,
    }]

    # 3. Injected final response checkpoint includes provider_state
    inj_provider = MagicMock(spec=LLMProvider)
    inj_provider.can_resume_conversation_state.return_value = True
    inj_provider.supports_native_compaction.return_value = False
    inj_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="first answer", provider_state=first_state),
        LLMResponse(content="second answer", provider_state=second_state),
    ])
    inj_tools = MagicMock()
    inj_tools.get_definitions.return_value = []
    inj_cps: list[dict] = []
    injections = [[{"role": "user", "content": "follow up"}], []]

    async def record_inj_cp(payload: dict) -> None:
        inj_cps.append(payload)

    async def inject() -> list[dict]:
        return injections.pop(0)

    await AgentRunner().run(make_run_spec(
        inj_provider,
        initial_messages=[{"role": "user", "content": "start"}],
        tools=inj_tools,
        model="gpt-5.6",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        checkpoint_callback=record_inj_cp,
        injection_callback=inject,
    ))
    assert inj_cps[0]["phase"] == "final_response"
    assert inj_cps[0]["provider_state"].payload == first_state.payload

    # 4. Retryable model error preserves last completed provider_state with placeholder; non-retryable discards it
    err_provider = MagicMock(spec=LLMProvider)
    err_provider.can_resume_conversation_state.return_value = True
    err_provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="temporary upstream failure", finish_reason="error", error_kind="timeout",
    ))
    unsaved_input = {"role": "user", "content": "ephemeral follow-up"}
    err_res = await AgentRunner().run(make_run_spec(
        err_provider,
        initial_messages=[{"role": "system", "content": "system"}, unsaved_input],
        tools=inj_tools,
        model="gpt-5.6",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        provider_state=first_state.with_pending_messages([unsaved_input]),
    ))
    assert err_res.stop_reason == "error" and err_res.provider_state is not None
    assert err_res.provider_state.payload == first_state.payload
    assert err_res.provider_state.pending_messages[0] == unsaved_input
    assert err_res.provider_state.pending_messages[1]["role"] == "assistant"
    assert "model error" in err_res.provider_state.pending_messages[1]["content"]

    nr_provider = MagicMock(spec=LLMProvider)
    nr_provider.can_resume_conversation_state.return_value = True
    nr_provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="context length exceeded", finish_reason="error",
        error_status_code=400, error_should_retry=False,
    ))
    nr_res = await AgentRunner().run(make_run_spec(
        nr_provider,
        initial_messages=[{"role": "user", "content": "continue"}],
        tools=inj_tools,
        model="gpt-5.6",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        provider_state=first_state,
    ))
    assert nr_res.stop_reason == "error" and nr_res.provider_state is None


@pytest.mark.asyncio
async def test_runner_max_iterations_malformed_and_empty_recovery():
    from nanobot.agent.hook import AgentHook
    from nanobot.agent.runner import AgentRunner

    # 1. Max iterations fallback when finalization still tries tool calls
    p1 = MagicMock(spec=LLMProvider)
    p1.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="still working",
        tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
    ))
    t1 = MagicMock()
    t1.get_definitions.return_value = []
    t1.execute = AsyncMock(return_value="tool result")
    r1 = await AgentRunner().run(make_run_spec(
        p1, initial_messages=[], tools=t1, model="test-model",
        max_iterations=2, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert r1.stop_reason == "max_iterations"
    assert r1.final_content == (
        "I reached the maximum number of tool call iterations (2) "
        "without completing the task. You can try breaking the task into smaller steps."
    )
    assert r1.messages[-1]["role"] == "assistant" and r1.messages[-1]["content"] == r1.final_content
    assert p1.chat_stream_with_retry.await_count == 3
    assert p1.chat_stream_with_retry.await_args_list[-1].kwargs["tools"] is None
    assert t1.execute.await_count == 2

    # 2. No-tools finalization after max iterations preserves usage & events
    publish2 = AsyncMock()
    p2 = MagicMock(spec=LLMProvider)
    calls2: list[dict] = []

    async def chat_fin(*, messages, tools=None, **kwargs):
        calls2.append({"messages": messages, "tools": tools})
        if len(calls2) <= 2:
            return LLMResponse(
                content="still working",
                tool_calls=[ToolCallRequest(id=f"call_{len(calls2)}", name="list_dir", arguments={"path": "."})],
                usage=LLMUsage.reported(input_tokens=1, output_tokens=1),
            )
        return LLMResponse(
            content="Read the directory twice. More investigation remains.",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=10, output_tokens=7),
        )

    p2.chat_stream_with_retry = chat_fin
    t2 = MagicMock()
    t2.get_definitions.return_value = []
    t2.execute = AsyncMock(return_value="tool result")
    r2 = await AgentRunner().run(make_run_spec(
        p2, initial_messages=[{"role": "user", "content": "inspect the repo"}], tools=t2,
        model="test-model", max_iterations=2, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        events=EventSink(publish2),
    ))
    assert r2.stop_reason == "max_iterations"
    assert r2.final_content == "Read the directory twice. More investigation remains."
    assert r2.messages[-1] == {
        "role": "assistant",
        "content": "Read the directory twice. More investigation remains.",
        "_meta": {"response_input_ids": []},
    }
    assert len(calls2) == 3 and calls2[-1]["tools"] is None
    assert "tool-call budget" in calls2[-1]["messages"][-1]["content"]
    assert t2.execute.await_count == 2
    assert r2.usage is not None and (r2.usage.input_tokens, r2.usage.output_tokens) == (12, 9)
    assert [(i.input_tokens, i.output_tokens) for i in r2.round_usages] == [(1, 1), (1, 1), (10, 7)]
    completed2 = [c.args[0] for c in publish2.await_args_list
                  if isinstance(c.args[0], ModelRequestEvent) and c.args[0].phase == "completed"]
    assert completed2[-1].round_usages == tuple(r2.round_usages) and completed2[-1].usage == r2.usage

    # 3. Malformed tool call retry and no-tools recovery accounting
    publish3 = AsyncMock()
    p3 = MagicMock(spec=LLMProvider)
    calls3: list[dict] = []

    async def chat_malformed(*, messages, tools=None, **kwargs):
        calls3.append({"messages": messages, "tools": tools, **kwargs})
        attempt = len(calls3)
        return LLMResponse(
            content=f"attempt {attempt}" if attempt < 3 else "recovered answer",
            tool_calls=[ToolCallRequest(id=f"bad_{attempt}", name="", arguments={})] if attempt < 3 else [],
            finish_reason="tool_calls" if attempt < 3 else "stop",
            usage=LLMUsage.reported(input_tokens=10 * attempt, output_tokens=attempt),
        )

    p3.chat_stream_with_retry = chat_malformed
    t3 = MagicMock()
    definitions = [{"type": "function", "function": {"name": "lookup", "parameters": {}}}]
    t3.get_definitions.return_value = definitions
    t3.execute = AsyncMock()
    hook3 = AgentHook()
    hook3.wants_streaming = MagicMock(return_value=True)
    r3 = await AgentRunner().run(make_run_spec(
        p3, initial_messages=[{"role": "user", "content": "do task"}], tools=t3,
        model="test-model", max_iterations=1, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=hook3, events=EventSink(publish3),
    ))
    assert r3.final_content == "recovered answer" and r3.stop_reason == "completed"
    assert r3.messages == [
        {"role": "user", "content": "do task"},
        {"role": "assistant", "content": "recovered answer", "_meta": {"response_input_ids": []}},
    ]
    assert [item["tools"] for item in calls3] == [definitions, definitions, None]
    assert ["on_content_delta" in item for item in calls3] == [True, True, False]
    assert [item["provider_context"].response_preset for item in calls3] == ["", "", ""]
    assert calls3[1]["messages"][-1]["content"].startswith(calls3[0]["messages"][-1]["content"])
    assert "attempt 1" in calls3[1]["messages"][-1]["content"]
    assert calls3[2]["messages"][-1]["content"].startswith(calls3[1]["messages"][-1]["content"])
    assert "attempt 2" in calls3[2]["messages"][-1]["content"]
    t3.execute.assert_not_awaited()
    assert r3.usage is not None and (r3.usage.input_tokens, r3.usage.output_tokens) == (60, 6)
    assert [(i.input_tokens, i.output_tokens) for i in r3.round_usages] == [(60, 6)]
    completed3 = [c.args[0] for c in publish3.await_args_list
                  if isinstance(c.args[0], ModelRequestEvent) and c.args[0].phase == "completed"]
    assert [len(e.round_usages) for e in completed3] == [1, 1, 1]
    assert completed3[-1].round_usages == tuple(r3.round_usages) and completed3[-1].usage == r3.usage

    # 4. Empty final response retries with summary prompt, or reports empty_final_response without fabrication
    publish4 = AsyncMock()
    p4 = MagicMock(spec=LLMProvider)
    calls4: list[dict] = []

    async def chat_empty_retry(*, messages, tools=None, **kwargs):
        calls4.append({"messages": messages, "tools": tools})
        if len(calls4) <= 2:
            return LLMResponse(content=None, tool_calls=[], usage=LLMUsage.reported(input_tokens=5, output_tokens=1))
        return LLMResponse(content="final answer", tool_calls=[], usage=LLMUsage.reported(input_tokens=3, output_tokens=7))

    p4.chat_stream_with_retry = chat_empty_retry
    t4 = MagicMock()
    t4.get_definitions.return_value = []
    r4 = await AgentRunner().run(make_run_spec(
        p4, initial_messages=[{"role": "user", "content": "do task"}], tools=t4,
        model="test-model", max_iterations=3, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        events=EventSink(publish4),
    ))
    assert r4.final_content == "final answer" and len(calls4) == 3
    assert calls4[0]["tools"] is not None and calls4[1]["tools"] is not None and calls4[2]["tools"] is None
    assert r4.usage is not None and (r4.usage.input_tokens, r4.usage.output_tokens) == (13, 9)
    assert [(i.input_tokens, i.output_tokens) for i in r4.round_usages] == [(5, 1), (5, 1), (3, 7)]
    completed4 = [c.args[0] for c in publish4.await_args_list
                  if isinstance(c.args[0], ModelRequestEvent) and c.args[0].phase == "completed"]
    assert completed4[-1].round_usages == tuple(r4.round_usages) and completed4[-1].usage == r4.usage

    p5 = MagicMock(spec=LLMProvider)
    p5.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content=None, tool_calls=[], usage=None))
    r5 = await AgentRunner().run(make_run_spec(
        p5, initial_messages=[{"role": "user", "content": "do task"}], tools=t4,
        model="test-model", max_iterations=3, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert r5.final_content is None
    assert r5.failure_error_kind == "empty_final_response"
    assert r5.messages == [{"role": "user", "content": "do task"}]
    assert r5.stop_reason == "empty_final_response"

    # 5. Empty finalization retry discards candidate provider_state when no-tools call returns tool_calls
    candidate = ProviderConversationState(
        kind="openai_responses", provider="openai:test", model="test-model", version=1,
        payload={"items": [{"type": "function_call", "call_id": "call_1", "name": "exec", "arguments": "{}"}]},
    )
    p6 = MagicMock(spec=LLMProvider)
    p6.can_resume_conversation_state.return_value = True
    p6.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[], usage=None),
        LLMResponse(content=None, tool_calls=[], usage=None),
        LLMResponse(
            content="finalized without tools",
            tool_calls=[ToolCallRequest(id="call_1", name="exec", arguments={})],
            finish_reason="stop",
            provider_state=candidate,
            usage=None,
        ),
    ])
    t6 = MagicMock()
    t6.get_definitions.return_value = []
    t6.execute = AsyncMock(return_value="must not run")
    r6 = await AgentRunner().run(make_run_spec(
        p6, initial_messages=[{"role": "user", "content": "do task"}], tools=t6,
        model="test-model", max_iterations=3, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    t6.execute.assert_not_awaited()
    assert r6.final_content == "finalized without tools" and r6.provider_state is None

    # 6. Empty intermediate response does not break an ongoing tool chain
    p7 = MagicMock(spec=LLMProvider)
    c7 = 0

    async def chat_chain(*, messages, tools=None, **kwargs):
        nonlocal c7
        c7 += 1
        if c7 == 1:
            return LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="tc1", name="read_file", arguments={"path": "a.txt"})],
                usage=LLMUsage.reported(input_tokens=10, output_tokens=5),
            )
        if c7 == 2:
            return LLMResponse(content=None, tool_calls=[], usage=LLMUsage.reported(input_tokens=10, output_tokens=1))
        if c7 == 3:
            return LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="tc2", name="read_file", arguments={"path": "b.txt"})],
                usage=LLMUsage.reported(input_tokens=10, output_tokens=5),
            )
        return LLMResponse(
            content="Here are the results.", tool_calls=[],
            usage=LLMUsage.reported(input_tokens=10, output_tokens=10),
        )

    p7.chat_stream_with_retry = chat_chain
    t7 = MagicMock()
    t7.get_definitions.return_value = [{"type": "function", "function": {"name": "read_file"}}]
    t7.execute = AsyncMock(return_value="file content")
    r7 = await AgentRunner().run(make_run_spec(
        p7, initial_messages=[{"role": "user", "content": "read both files"}], tools=t7,
        model="test-model", max_iterations=10, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert r7.final_content == "Here are the results." and r7.stop_reason == "completed"
    assert c7 == 4 and "read_file" in r7.tools_used


@pytest.mark.asyncio
async def test_runner_policy_terminals_and_length_recovery():
    from nanobot.agent.runner import AgentRunner

    tools = MagicMock()
    tools.get_definitions.return_value = []

    # 1. Policy terminals (refusal, content_filter) do not retry blank responses or auto-continue goals
    for finish_reason in ("refusal", "content_filter"):
        p_blank = MagicMock(spec=LLMProvider)
        p_blank.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content=None, finish_reason=finish_reason,
        ))
        r_blank = await AgentRunner().run(make_run_spec(
            p_blank, initial_messages=[{"role": "user", "content": "do task"}], tools=tools,
            model="test-model", max_iterations=3, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))
        assert p_blank.chat_stream_with_retry.await_count == 1
        assert r_blank.final_content is None
        assert r_blank.failure_error_kind == "empty_final_response"
        assert r_blank.messages == [{"role": "user", "content": "do task"}]
        assert r_blank.stop_reason == "empty_final_response"

        p_policy = MagicMock(spec=LLMProvider)
        p_policy.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content="Request blocked by provider policy.", finish_reason=finish_reason,
        ))
        terminal_inj = AsyncMock(return_value=[])
        r_policy = await AgentRunner().run(make_run_spec(
            p_policy, initial_messages=[{"role": "user", "content": "do task"}], tools=tools,
            model="test-model", max_iterations=3, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            continuation_callback=AsyncMock(return_value="Continue the goal."),
            terminal_injection_callback=terminal_inj,
        ))
        assert p_policy.chat_stream_with_retry.await_count == 1
        terminal_inj.assert_not_awaited()
        assert r_policy.final_content == "Request blocked by provider policy."
        assert r_policy.stop_reason == "completed"

    # 2. Length recovery concatenates all segments and keeps response_input_ids
    p_len = MagicMock(spec=LLMProvider)
    p_len.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="first ", finish_reason="length"),
        LLMResponse(content="second ", finish_reason="length"),
        LLMResponse(content="third", finish_reason="stop"),
    ])
    r_len = await AgentRunner().run(make_run_spec(
        p_len,
        initial_messages=[{"role": "user", "content": "give a long answer", "_meta": {"input_id": "long"}}],
        tools=tools, model="test-model", max_iterations=5, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert r_len.final_content == "first second third"
    assert [m["content"] for m in r_len.messages if m.get("role") == "assistant"] == ["first", "second", "third"]
    assert p_len.chat_stream_with_retry.await_count == 3
    assert [m["_meta"]["response_input_ids"] for m in r_len.messages if m.get("role") == "assistant"] == [["long"]] * 3

    # 3. Length recovery preserves partial prefix at max_iterations
    p_lim = MagicMock(spec=LLMProvider)
    p_lim.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="partial answer", finish_reason="length")
    )
    r_lim = await AgentRunner().run(make_run_spec(
        p_lim,
        initial_messages=[{"role": "user", "content": "give a long answer"}],
        tools=tools, model="test-model", max_iterations=1, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        finalize_on_max_iterations=False, max_iterations_message="limit reached",
    ))
    assert p_lim.chat_stream_with_retry.await_count == 1
    assert r_lim.stop_reason == "max_iterations"
    assert r_lim.final_content == "partial answer\n\nlimit reached"
    assert r_lim.pending_stream_content == "\n\nlimit reached"
    assert [m["content"] for m in r_lim.messages if m.get("role") == "assistant"] == ["partial answer", "limit reached"]

    # 4. Length recovery does not leak across tool calls
    p_tc = MagicMock(spec=LLMProvider)
    p_tc.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="working", finish_reason="length"),
        LLMResponse(
            content=None,
            tool_calls=[ToolCallRequest(id="call_1", name="read_file", arguments={"path": "x"})],
            finish_reason="tool_calls",
        ),
        LLMResponse(content="final answer", finish_reason="stop"),
    ])
    t_tc = MagicMock()
    t_tc.get_definitions.return_value = []
    t_tc.execute = AsyncMock(return_value="file content")
    r_tc = await AgentRunner().run(make_run_spec(
        p_tc, initial_messages=[{"role": "user", "content": "inspect a file"}],
        tools=t_tc, model="test-model", max_iterations=5, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert r_tc.final_content == "final answer"
    assert r_tc.tools_used == ["read_file"]


@pytest.mark.asyncio
async def test_runner_request_and_interrupted_output_ownership(tmp_path):
    from nanobot.agent.hook import AgentHook
    from nanobot.agent.runner import AgentRunner
    from nanobot.session.manager import Session, SessionManager
    from nanobot.session.message_metadata import persisted_message

    for automated in (False, True):
        # 1. Continuation preserves request ownership
        p1 = MagicMock(spec=LLMProvider)
        p1.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content="first"), LLMResponse(content="continued"),
        ])
        tools = MagicMock()
        tools.get_definitions.return_value = []
        inputs = [
            {"role": "user", "content": "old", "_meta": {"input_id": "old"}},
            {"role": "assistant", "content": "old answer"},
            ({"role": "user", "content": "scheduled", "_automation_turn": True}
             if automated else {"role": "user", "content": "new", "_meta": {"input_id": "new"}}),
        ]
        res1 = await AgentRunner().run(make_run_spec(
            p1, initial_messages=inputs, tools=tools, model="test-model",
            max_iterations=2, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            continuation_callback=AsyncMock(side_effect=["Continue", None]),
        ))
        answers = [m for m in res1.messages if m.get("role") == "assistant"][-2:]
        assert [m["_meta"]["response_input_ids"] for m in answers] == (
            [[], []] if automated else [["new"], ["new"]]
        )

        # 2. Interrupted streamed output ownership survives persistence and later checkpoints
        case_dir = tmp_path / f"interrupted_{automated}"
        case_dir.mkdir()
        p2 = MagicMock(spec=LLMProvider)
        calls = 0

        async def chat_interrupted(**kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                await kwargs["on_content_delta"]("partial")
                return LLMResponse(content="failed", finish_reason="error")
            return LLMResponse(content="done")

        p2.chat_stream_with_retry = chat_interrupted
        hook = AgentHook()
        hook.wants_streaming = MagicMock(return_value=True)
        checkpoints: list[dict] = []

        async def checkpoint(payload):
            checkpoints.append(payload)

        initial = [{"role": "user", "content": "task", **(
            {"_automation_turn": True} if automated else {"_meta": {"input_id": "input-1"}}
        )}]
        injection = {"role": "user", "content": "follow up", "_meta": {"input_id": "next"}}
        drain = AsyncMock(side_effect=[[], [], [injection], [], [], []])
        res2 = await AgentRunner().run(make_run_spec(
            p2, initial_messages=initial, tools=tools, model="test-model",
            max_iterations=3, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=hook, checkpoint_callback=checkpoint, injection_callback=drain,
        ))
        interrupted = next(m for m in res2.messages if m.get("_interrupted"))
        assert interrupted["_meta"]["response_input_ids"] == ([] if automated else ["input-1"])
        manager = SessionManager(case_dir)
        manager.save(Session(key="cli:ownership", messages=[persisted_message(m) for m in res2.messages]))
        loaded = manager.read_session_snapshot("cli:ownership")
        persisted_interrupted = next(m for m in loaded.messages if m.get("_interrupted"))
        assert persisted_interrupted == persisted_message(interrupted)
        assert persisted_interrupted["response_input_ids"] == ([] if automated else ["input-1"])
        assert any(interrupted in cp["preceding_messages"] for cp in checkpoints)
