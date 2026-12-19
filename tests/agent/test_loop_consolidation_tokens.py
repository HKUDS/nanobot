import json
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.filesystem import ListDirTool
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.channels.turn_notices import turn_failure_notice_text
from nanobot.providers.base import (
    GenerationSettings,
    LLMResponse,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.session.summary import SUMMARY_CONTINUATION_TEXT


def _make_loop(
    tmp_path,
    *,
    estimated_tokens: int,
    context_window_tokens: int,
    max_tokens: int = 0,
) -> AgentLoop:
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=max_tokens)
    provider.estimate_prompt_tokens.return_value = (estimated_tokens, "test-counter")
    _response = LLMResponse(content="ok", tool_calls=[])
    provider.chat_stream_with_retry = AsyncMock(return_value=_response)

    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        context_window_tokens=context_window_tokens,
    )
    loop.tools.get_definitions = MagicMock(return_value=[])
    return loop


@pytest.mark.asyncio
async def test_runner_pressure_commits_summary_and_current_delta(tmp_path) -> None:
    loop = _make_loop(
        tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100,
    )
    loop.runtime_resolver.runtime.provider.can_resume_conversation_state.return_value = False
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]

    session = loop.sessions.get_or_create("cli:test")
    session.messages = [
        {"role": role, "content": f"old-{role}-{turn}"}
        for turn in range(6)
        for role in ("user", "assistant")
    ]
    loop.sessions.save(session)

    def estimate(messages, _tools, _model):
        contents = [str(message.get("content")) for message in messages]
        if contents and "SNIP" in contents[-1]:
            return 300, "test-counter"
        if any(content.startswith("old-") for content in contents):
            return 600, "test-counter"
        return 100, "test-counter"

    loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="Current checkpoint.", tool_calls=[]),
        LLMResponse(content="done", tool_calls=[]),
    ])

    result = await loop.process_direct("continue the task", session_key="cli:test")

    assert result.content == "done"
    assert loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_count == 2
    model_request = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
    assert "Current checkpoint." in model_request[0]["content"]
    assert [message["role"] for message in model_request] == ["system", "user"]
    assert model_request[1]["content"].startswith("continue the task\n\n")
    assert f"Current project (JSON path): {json.dumps(str(tmp_path.resolve()), ensure_ascii=False)}" in model_request[1]["content"]

    reloaded = loop.sessions.get_or_create("cli:test")
    assert reloaded.messages[0]["content"] == "old-user-0"
    assert reloaded.metadata["_last_summary"]["text"] == "Current checkpoint."
    assert reloaded.messages[reloaded.last_archived]["content"] == (
        SUMMARY_CONTINUATION_TEXT
    )
    assert [message["content"] for message in reloaded.get_history(include_runtime_context=False)] == [
        "continue the task",
        "done",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("history", [False, True])
@pytest.mark.parametrize("provider_rejects", [False, True])
async def test_context_overflow_notice_for_chat_and_compaction(tmp_path, history, provider_rejects) -> None:
    loop = _make_loop(tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100)
    msg = InboundMessage(channel="qq", sender_id="user", chat_id="chat", content="Next question")
    if history:
        session = loop.sessions.get_or_create(msg.session_key)
        session.add_message("user", "Earlier question")
        session.add_message("assistant", "Earlier answer")
        loop.sessions.save(session)

    def estimate(messages, _tools, _model):
        # With history, force a summary before the next chat request.
        fits = provider_rejects and (not history or "SNIP" in messages[-1]["content"])
        return (100 if fits else 2_000), "test-counter"

    loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
    chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
    chat.return_value = LLMResponse(
        content="Prompt is too long: private detail", finish_reason="error", error_status_code=400,
    )
    completions = []
    loop.bus.subscribe(completions.append, TurnCompleted)
    try:
        await run_session(loop, msg)
        assert chat.await_count == int(provider_rejects)
        completed, = completions
        assert completed.failure_error_kind == "context_window_exceeded"
        assert completed.failure_message is None
        events = [loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound.qsize())]
        notice, = [event for event in events if isinstance(event, TurnFailureNotice)]
        assert notice == TurnFailureNotice("model", "context_window_exceeded")
        assert turn_failure_notice_text(notice) == (
            "This request exceeds the model's context window. Shorten your input or start a new session with /new."
        )
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_chat_continues_after_automatic_summary_fails(tmp_path) -> None:
    loop = _make_loop(tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100)
    loop.runtime_resolver.runtime.provider.can_resume_conversation_state.return_value = False
    session = loop.sessions.get_or_create("websocket:retry")
    session.add_message("user", "Keep all invoices.")
    session.add_message("assistant", "Noted.")
    loop.sessions.save(session)
    original = list(session.messages)

    def estimate(messages, _tools, _model):
        # The history triggers chat compaction but fits in a single summary request.
        has_history = any(m.get("content") == "Noted." for m in messages)
        return (600 if has_history else 100), "test-counter"

    loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
    chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
    chat.side_effect = [
        LLMResponse(content=None, finish_reason="error"),
        LLMResponse(content="The user asked which invoices to keep."),
        LLMResponse(content="Keep them all."),
    ]

    async def send(text):
        await run_session(loop, InboundMessage(channel="websocket", sender_id="user", chat_id="retry", content=text))

    await send("Which invoices should I keep?")
    failed = await loop.sessions.state.get(session.key)
    chat.assert_awaited_once()
    assert failed.messages[:len(original)] == original
    assert failed.last_archived == 0 and "_last_summary" not in failed.metadata
    assert loop.context.memory.read_unprocessed_history(0) == []

    await send("Please continue.")
    _, retry, answer = chat.await_args_list
    assert any("Which invoices should I keep?" in str(m.get("content")) for m in retry.kwargs["messages"])
    assert "The user asked which invoices to keep." in answer.kwargs["messages"][0]["content"]
    assert "Please continue." in answer.kwargs["messages"][-1]["content"]
    saved = await loop.sessions.state.get(session.key)
    assert saved.messages[-1]["content"] == "Keep them all."


@pytest.mark.asyncio
async def test_ephemeral_runner_pressure_summarizes_without_persisting(tmp_path) -> None:
    loop = _make_loop(
        tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100,
    )
    loop.runtime_resolver.runtime.provider.can_resume_conversation_state.return_value = False
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]

    session = loop.sessions.get_or_create("cli:ephemeral")
    session.messages = [
        {"role": role, "content": f"old-{role}-{turn}"}
        for turn in range(6)
        for role in ("user", "assistant")
    ]
    original_messages = [dict(message) for message in session.messages]
    loop.sessions.save(session)

    def estimate(messages, _tools, _model):
        contents = [str(message.get("content")) for message in messages]
        if contents and "SNIP" in contents[-1]:
            return 300, "test-counter"
        if any(content.startswith("old-") for content in contents):
            return 600, "test-counter"
        return 100, "test-counter"

    loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="Transient checkpoint.", tool_calls=[]),
        LLMResponse(content="done", tool_calls=[]),
    ])

    result = await loop.process_direct(
        "continue the task",
        session_key="cli:ephemeral",
        ephemeral=True,
    )

    assert result.content == "done"
    assert loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_count == 2
    model_request = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
    assert "Transient checkpoint." in model_request[0]["content"]
    assert model_request[1]["content"].startswith("continue the task\n\n")
    assert f"Current project (JSON path): {json.dumps(str(tmp_path.resolve()), ensure_ascii=False)}" in model_request[1]["content"]

    reloaded = loop.sessions.get_or_create("cli:ephemeral")
    assert reloaded.messages[: len(original_messages)] == original_messages
    assert all(
        "Transient checkpoint." not in str(message.get("content"))
        for message in reloaded.messages
    )
    assert "_last_summary" not in reloaded.metadata
    assert loop.context.memory.read_unprocessed_history(since_cursor=0) == []


@pytest.mark.asyncio
async def test_ephemeral_tool_loop_retries_empty_summary_before_next_model_call(
    tmp_path, monkeypatch,
) -> None:
    loop = _make_loop(
        tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100,
    )
    loop.runtime_resolver.runtime.provider.can_resume_conversation_state.return_value = False
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]
    execute = AsyncMock(return_value="large-result")
    monkeypatch.setattr(ListDirTool, "execute", execute)

    def estimate(messages, _tools, _model):
        contents = [str(message.get("content")) for message in messages]
        if contents and "SNIP" in contents[-1]:
            return 300, "test-counter"
        if sum(message.get("role") == "tool" for message in messages) >= 2:
            return 600, "test-counter"
        return 100, "test-counter"

    normal_calls = 0
    summary_attempts = 0

    async def respond(*, messages, **_kwargs):
        nonlocal normal_calls, summary_attempts
        contents = [str(message.get("content")) for message in messages]
        if contents and "SNIP" in contents[-1]:
            summary_attempts += 1
            return LLMResponse(content="" if summary_attempts < 3 else "Tool-loop checkpoint.")
        normal_calls += 1
        if normal_calls <= 2:
            return LLMResponse(
                content="checking",
                tool_calls=[ToolCallRequest(
                    id=f"call-{normal_calls}",
                    name="list_dir",
                    arguments={"path": "."},
                )],
            )
        return LLMResponse(content="done", tool_calls=[])

    loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=respond)

    result = await loop.process_direct(
        "inspect the workspace",
        session_key="cli:ephemeral-tool-loop",
        ephemeral=True,
    )

    assert result.content == "done"
    assert summary_attempts == 3
    assert execute.await_count == 2
    model_request = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list[-1].kwargs["messages"]
    assert "Tool-loop checkpoint." in model_request[0]["content"]
    assert sum(message.get("role") == "tool" for message in model_request) == 1
    assert loop.context.memory.read_unprocessed_history(since_cursor=0) == []


@pytest.mark.asyncio
async def test_native_provider_compaction_commits_portable_terminal_checkpoint(
    tmp_path,
) -> None:
    loop = _make_loop(tmp_path, estimated_tokens=100, context_window_tokens=2_000)
    session = loop.sessions.get_or_create("cli:native")
    session.messages = [
        {"role": "user", "content": "accepted history"},
        {"role": "assistant", "content": "accepted answer"},
    ]
    loop.sessions.save(session)
    compacted_state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="test-model",
        version=1,
        payload={"items": [{"type": "compaction", "encrypted_content": "opaque"}]},
    )
    loop.runtime_resolver.runtime.provider.can_resume_conversation_state.return_value = True
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="done",
        provider_state=compacted_state,
        provider_compaction_applied=True,
        provider_compaction_state=compacted_state,
        provider_compaction_scope="current_request",
    ))
    loop.consolidator.summarize_provider_compaction = AsyncMock(
        return_value="portable terminal checkpoint",
    )

    result = await loop.process_direct("continue", session_key="cli:native")

    assert result.content == "done"
    summarize = loop.consolidator.summarize_provider_compaction
    summarize.assert_awaited_once()
    assert summarize.await_args.args[0] == compacted_state
    accepted = summarize.await_args.args[1]
    accepted_contents = [message.get("content") for message in accepted]
    assert "accepted history" in accepted_contents
    assert "accepted answer" in accepted_contents
    assert any(content.startswith("continue\n\n") for content in accepted_contents)
    assert "done" not in accepted_contents
    reloaded = loop.sessions.get_or_create("cli:native")
    assert reloaded.provider_state is None
    assert reloaded.metadata["_last_summary"]["text"] == (
        "portable terminal checkpoint"
    )
    assert reloaded.messages[reloaded.last_archived]["content"] == (
        SUMMARY_CONTINUATION_TEXT
    )
    assert [message["content"] for message in reloaded.get_history()] == [
        "done",
    ]
