import json
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session
from nanobot.agent.context_governance import ContextWindowExceededError
from nanobot.agent.loop import AgentLoop
from nanobot.agent.memory import ArchiveError
from nanobot.agent.tools.filesystem import ListDirTool
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import (
    SYNTHETIC_USER_CONTENT,
    GenerationSettings,
    LLMResponse,
    LLMUsage,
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
    provider = MagicMock()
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
    loop.consolidator._SAFETY_BUFFER = 0
    return loop


@pytest.mark.asyncio
async def test_runner_pressure_commits_summary_and_current_delta(tmp_path) -> None:
    loop = _make_loop(
        tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100,
    )
    loop.provider.can_resume_conversation_state.return_value = False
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

    loop.provider.estimate_prompt_tokens.side_effect = estimate
    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="Current checkpoint.", tool_calls=[]),
        LLMResponse(content="done", tool_calls=[]),
    ])

    result = await loop.process_direct("continue the task", session_key="cli:test")

    assert result.content == "done"
    assert loop.provider.chat_stream_with_retry.await_count == 2
    model_request = loop.provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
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
@pytest.mark.parametrize("outcome", ["success", "interrupted", "no_prefix", "no_room"])
async def test_over_budget_archive_keeps_the_unsummarized_tool_round(tmp_path, outcome):
    def open_loop():
        loop = _make_loop(tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100)
        loop.provider.can_resume_conversation_state.return_value = False
        loop.provider.aclose = AsyncMock()
        return loop

    loop = open_loop()
    key = "cli:prefix"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "already covered")
    session.commit_summary_checkpoint("earlier checkpoint")
    session.add_message("user", "older")
    session.add_message("user", "/status", _command=True)
    session.add_message("user", "details")
    session.add_message("assistant", "noted")
    calls = [ToolCallRequest(id=i, name="list_dir", arguments={}).to_openai_tool_call() for i in ("a", "b")]
    session.add_message("assistant", "", tool_calls=calls)
    for i in ("a", "b"):
        session.add_message("tool", f"result {i}", tool_call_id=i, name="list_dir")
    loop.sessions.save(session)

    def estimate(messages, _tools, _model):
        # Even a cut just before result b would fit, but would split the parallel calls.
        if "SNIP" in messages[-1]["content"]:
            return (1525 if outcome == "no_prefix" or messages[-2].get("tool_call_id") == "b" else 1524), "test"
        return (600 if outcome == "no_room" or "checkpoint text" not in messages[0]["content"] else 100), "test"

    loop.provider.estimate_prompt_tokens.side_effect = estimate
    chat = loop.provider.chat_stream_with_retry
    chat.side_effect = [
        LLMResponse(content="checkpoint text"),
        RuntimeError("interrupted") if outcome == "interrupted" else LLMResponse(content="done"),
    ]
    try:
        request = loop.process_direct("what next?", session_key=key)
        if outcome in ("no_prefix", "no_room"):
            with pytest.raises(ArchiveError if outcome == "no_prefix" else ContextWindowExceededError):
                await request
            assert chat.await_count == int(outcome == "no_room")
            saved = await loop.sessions.state.get(key)
            assert saved.last_archived == 1 and saved.metadata["_last_summary"]["text"] == "earlier checkpoint"
            assert loop.context.memory.read_unprocessed_history(0) == []
            return
        if outcome == "interrupted":
            with pytest.raises(RuntimeError, match="interrupted"):
                await request
        else:
            assert (await request).content == "done"
        archive, answer = chat.await_args_list
        assert [m["content"] for m in archive.kwargs["messages"][1:-1]] == ["older\n\ndetails", "noted"]
        assert archive.kwargs["tools"] == answer.kwargs["tools"]
        rebuilt = answer.kwargs["messages"]
        assert "checkpoint text" in rebuilt[0]["content"]
        assert rebuilt[1] == {"role": "user", "content": SYNTHETIC_USER_CONTENT}
        assert rebuilt[2]["tool_calls"] == calls
        assert [m["content"] for m in rebuilt[3:5]] == ["result a", "result b"]
        assert rebuilt[5]["content"].startswith("what next?")
    finally:
        await loop.aclose()

    loop = open_loop()
    try:
        await loop.process_direct("continue", session_key=key)
        replay = loop.provider.chat_stream_with_retry.await_args.kwargs["messages"]
        assert replay[1:5] == rebuilt[1:5]
        assert "checkpoint text" in replay[0]["content"]
        saved = await loop.sessions.state.get(key)
        assert saved.last_archived == 6
        assert all(m.get("content") != SYNTHETIC_USER_CONTENT for m in saved.messages)
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_reported_archive_overflow_reuses_the_original_request_prefix(tmp_path, monkeypatch):
    loop = _make_loop(tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100)
    loop.provider.can_resume_conversation_state.return_value = False
    loop.provider.aclose = AsyncMock()
    loop.tools.get_definitions.return_value = [{"type": "function", "function": {"name": "list_dir"}}]
    execute = AsyncMock(return_value="directory listing")
    monkeypatch.setattr(ListDirTool, "execute", execute)
    session = loop.sessions.get_or_create("cli:measured")
    session.add_message("user", "remember this")
    session.add_message("assistant", "noted")
    loop.sessions.save(session)
    chat = loop.provider.chat_stream_with_retry
    # Local chat estimate fits. The provider reports 1450, so the archive instruction
    # alone (+100) crosses the 1524 budget. A shorter request needs a fresh count.
    chat.side_effect = [
        LLMResponse(content=None, usage=LLMUsage.reported(input_tokens=1450, output_tokens=10),
                    tool_calls=[ToolCallRequest(id="ls", name="list_dir", arguments={"path": "."})]),
        LLMResponse(content="new checkpoint"),
        LLMResponse(content="answer"),
    ]
    try:
        assert (await loop.process_direct("inspect", session_key=session.key)).content == "answer"
        first, archive, answer = [c.kwargs for c in chat.await_args_list]
        assert first["tools"] == archive["tools"] == answer["tools"]
        assert first["tools"]
        assert archive["messages"][:-1] == first["messages"][:-1]
        assert "SNIP" in archive["messages"][-1]["content"]
        assert "new checkpoint" in answer["messages"][0]["content"]
        assert answer["messages"][1] == first["messages"][-1]
        assert answer["messages"][-1]["content"] == "directory listing"
        execute.assert_awaited_once()
        saved = await loop.sessions.state.get(session.key)
        assert saved.last_archived == 2
        assert saved.get_history(include_runtime_context=False)[0]["content"] == "inspect"
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_chat_continues_after_automatic_summary_fails(tmp_path) -> None:
    loop = _make_loop(tmp_path, estimated_tokens=100, context_window_tokens=1_624, max_tokens=100)
    loop.provider.can_resume_conversation_state.return_value = False
    session = loop.sessions.get_or_create("websocket:retry")
    session.add_message("user", "Keep all invoices.")
    session.add_message("assistant", "Noted.")
    loop.sessions.save(session)
    original = list(session.messages)

    def estimate(messages, _tools, _model):
        # The history triggers chat compaction but fits in a single summary request.
        has_history = any(m.get("content") == "Noted." for m in messages)
        return (600 if has_history else 100), "test-counter"

    loop.provider.estimate_prompt_tokens.side_effect = estimate
    chat = loop.provider.chat_stream_with_retry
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
    loop.provider.can_resume_conversation_state.return_value = False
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

    loop.provider.estimate_prompt_tokens.side_effect = estimate
    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="Transient checkpoint.", tool_calls=[]),
        LLMResponse(content="done", tool_calls=[]),
    ])

    result = await loop.process_direct(
        "continue the task",
        session_key="cli:ephemeral",
        ephemeral=True,
    )

    assert result.content == "done"
    assert loop.provider.chat_stream_with_retry.await_count == 2
    model_request = loop.provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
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
    loop.provider.can_resume_conversation_state.return_value = False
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

    loop.provider.estimate_prompt_tokens.side_effect = estimate
    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=respond)

    result = await loop.process_direct(
        "inspect the workspace",
        session_key="cli:ephemeral-tool-loop",
        ephemeral=True,
    )

    assert result.content == "done"
    assert summary_attempts == 3
    assert execute.await_count == 2
    model_request = loop.provider.chat_stream_with_retry.await_args_list[-1].kwargs["messages"]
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
    loop.provider.can_resume_conversation_state.return_value = True
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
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
