from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop, mock_session_manager
from nanobot.agent.context import TranscriptInput
from nanobot.agent.goal_permission import goal_mutation_allowed
from nanobot.agent.tools.context import RequestContext
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import StreamedResponseEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import AgentDefaults
from nanobot.events import ModelRequestEvent, RetryStatusEvent
from nanobot.goal.assembly import install_goal
from nanobot.providers.base import (
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    ToolCallRequest,
)
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_INPUT_META,
    WEBUI_QUOTE_METADATA,
    RuntimeContextBlock,
    public_history_message,
    webui_quote_runtime_context,
)
from nanobot.session.goal_state import GOAL_STATE_KEY
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.progress_events import output_events

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars
_GOAL_RUNTIME_GUIDANCE_TAG = "[Goal Runtime Guidance — host instructions]"


def _make_loop(tmp_path):
    bus = MessageBus()
    provider = MagicMock()
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.aclose = AsyncMock()
    provider.generation = GenerationSettings()

    with patch("nanobot.agent.loop.SubagentManager") as mock_sub_mgr:
        mock_sub_mgr.return_value.cancel_by_session = AsyncMock(return_value=0)
        loop = make_agent_loop(
            bus=bus, provider=provider, workspace=tmp_path,
            context_builder=MagicMock(workspace=tmp_path), session_manager=mock_session_manager(),
        )
    return loop


@pytest.mark.asyncio
async def test_runtime_context_persistence_quote_and_single_evaluation(tmp_path):
    # 1. Runtime context and lazy skill are persisted as stable prompt prefix for next turn
    ws1 = tmp_path / "prefix"
    ws1.mkdir()
    skill_dir = ws1 / "skills" / "review"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\n"
        "name: review\n"
        "description: Review changes.\n"
        "---\n\n"
        "Follow the unique review checklist.",
        encoding="utf-8",
    )
    provider = MagicMock()
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.aclose = AsyncMock()
    provider.generation = GenerationSettings()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="first answer", usage=None),
        LLMResponse(content="second answer", usage=None),
    ])
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=ws1, model="test-model")
    session = loop.sessions.get_or_create("cli:direct")
    provider_calls: list[str | None] = []

    async def provide_context(request):
        provider_calls.append(request.turn_id)
        return RuntimeContextBlock(source="test", content="stable provider context")

    loop.register_runtime_context_provider(provide_context)
    loop.register_runtime_context_provider(provide_context)

    await loop._process_message(InboundMessage(
        channel="cli", sender_id="user", chat_id="direct", content="first turn $review",
    ))
    await loop._process_message(InboundMessage(
        channel="cli", sender_id="user", chat_id="direct", content="second turn",
    ))

    first_request = provider.chat_stream_with_retry.await_args_list[0].kwargs["messages"]
    second_request = provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
    first_wire = LLMProvider._sanitize_empty_content(first_request)
    second_wire = LLMProvider._sanitize_empty_content(second_request)
    assert second_wire[: len(first_wire)] == first_wire
    assert first_wire[1] == second_wire[1]
    assert first_wire[0] == second_wire[0]
    assert "Follow the unique review checklist." not in first_wire[0]["content"]
    assert "Follow the unique review checklist." in first_wire[1]["content"]
    assert second_wire[2]["role"] == "assistant"
    assert second_wire[2]["content"] == "first answer"
    assert second_wire[3]["content"].startswith("second turn")
    assert len(provider_calls) == 2

    session = await loop.sessions.state.get(session.key)
    persisted_first_user = session.messages[0]
    assert persisted_first_user["content"] == first_wire[1]["content"]
    assert public_history_message(persisted_first_user)["content"] == "first turn $review"

    # 2. WebUI quote reaches model without leaking into public history
    ws2 = tmp_path / "quote"
    ws2.mkdir()
    q_provider = MagicMock()
    q_provider.get_default_model.return_value = "test-model"
    q_provider.generation = GenerationSettings()
    q_provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="answer", usage=None))
    q_loop = make_agent_loop(bus=MessageBus(), provider=q_provider, workspace=ws2, model="test-model")
    q_session = q_loop.sessions.get_or_create("websocket:chat")
    quote = webui_quote_runtime_context({WEBUI_QUOTE_METADATA: "the selected answer excerpt"})
    assert quote is not None

    await q_loop._process_message(InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat",
        content="What does this mean?",
        metadata={RUNTIME_CONTEXT_INPUT_META: [quote]},
    ))
    q_request = q_provider.chat_stream_with_retry.await_args.kwargs["messages"]
    assert "What does this mean?" in str(q_request)
    assert "the selected answer excerpt" in str(q_request)
    q_session = await q_loop.sessions.state.get(q_session.key)
    assert "the selected answer excerpt" in str(q_session.messages[0]["content"])
    assert public_history_message(q_session.messages[0])["content"] == "What does this mean?"

    # 3. Runtime context provider runs only once across multi-iteration tool turns
    ws3 = tmp_path / "single_eval"
    ws3.mkdir()
    (ws3 / "note.txt").write_text("hello", encoding="utf-8")
    t_provider = MagicMock()
    t_provider.get_default_model.return_value = "test-model"
    t_provider.generation = GenerationSettings()
    t_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="reading",
            tool_calls=[ToolCallRequest(
                id="call_read", name="read_file", arguments={"path": "note.txt"},
            )],
            usage=None,
        ),
        LLMResponse(content="done", usage=None),
    ])
    t_loop = make_agent_loop(bus=MessageBus(), provider=t_provider, workspace=ws3, model="test-model")
    t_calls = 0

    async def provide_frozen(_request):
        nonlocal t_calls
        t_calls += 1
        return RuntimeContextBlock(source="test", content="frozen context")

    t_loop.register_runtime_context_provider(provide_frozen)
    await t_loop._process_message(InboundMessage(
        channel="cli", sender_id="user", chat_id="direct", content="read the note",
    ))
    assert t_provider.chat_stream_with_retry.await_count == 2
    assert t_calls == 1
    for call in t_provider.chat_stream_with_retry.await_args_list:
        assert "frozen context" in str(call.kwargs["messages"])


@pytest.mark.asyncio
async def test_goal_command_execution_permission_and_iteration_budget(tmp_path):
    # 1. /goal command implements plan from prior discussion and records hidden guidance
    ws1 = tmp_path / "goal_ok"
    ws1.mkdir()
    provider = MagicMock()
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.aclose = AsyncMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="recording the agreed plan",
            tool_calls=[ToolCallRequest(
                id="call_create",
                name="create_goal",
                arguments={"objective": "Implement the agreed migration plan and run its tests."},
            )],
            usage=None,
        ),
        LLMResponse(
            content="closing goal",
            tool_calls=[ToolCallRequest(
                id="call_update",
                name="update_goal",
                arguments={"action": "complete", "recap": "Implemented and tested."},
            )],
            usage=None,
        ),
        LLMResponse(content="done", tool_calls=[], usage=None),
    ])
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=ws1, model="test-model",
        builtin_assembly=install_goal,
    )
    session = loop.sessions.get_or_create("cli:direct")
    session.add_message("user", "Let's agree on the migration implementation.")
    session.add_message("assistant", "Use the staged migration plan and run integration tests.")
    loop.sessions.save(session)

    result = await loop._process_message(InboundMessage(
        channel="cli", sender_id="user", chat_id="direct", content="/goal implement the plan above",
    ))
    assert result is not None
    assert result.content == "done"
    assert goal_mutation_allowed() is False
    session = await loop.sessions.state.get(session.key)
    assert session.metadata[GOAL_STATE_KEY]["status"] == "completed"
    first_request = provider.chat_stream_with_retry.await_args_list[0].kwargs["messages"]
    assert "staged migration plan" in str(first_request)
    assert "implement the plan above" in str(first_request)
    assert _GOAL_RUNTIME_GUIDANCE_TAG in str(first_request)
    assert session.messages[2]["content"] == "/goal implement the plan above"
    assert session.messages[3]["_hidden_history"] == {"kind": "goal_request"}
    assert _GOAL_RUNTIME_GUIDANCE_TAG in str(session.messages[3]["content"])

    # 2. Non-goal direct turn cannot reuse prior /goal command permission
    ws2 = tmp_path / "goal_denied"
    ws2.mkdir()
    d_provider = MagicMock()
    d_provider.get_default_model.return_value = "test-model"
    d_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="trying to create a goal",
            tool_calls=[ToolCallRequest(
                id="call_create",
                name="create_goal",
                arguments={"objective": "Unauthorized persistent objective."},
            )],
            usage=None,
        ),
        LLMResponse(content="handled as a one-time task", tool_calls=[], usage=None),
    ])
    d_loop = make_agent_loop(
        bus=MessageBus(), provider=d_provider, workspace=ws2, model="test-model",
        builtin_assembly=install_goal,
    )
    d_session = d_loop.sessions.get_or_create("cli:direct")
    d_session.add_message("user", "/goal old completed request")
    d_session.add_message("assistant", "The old request is complete.")

    d_result = await d_loop.process_direct(
        "Handle this as an ordinary one-time task.", session_key=d_session.key,
    )
    assert d_result is not None
    assert d_result.content == "handled as a one-time task"
    assert GOAL_STATE_KEY not in d_session.metadata
    second_request = d_provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
    assert "create_goal is unavailable for this turn" in str(second_request)

    # 3. Standard and /goal turns share the same max_tool_iterations budget and fallback message
    expected_msg = (
        "I reached the maximum number of tool call iterations (2) "
        "without completing the task. You can try breaking the task into smaller steps."
    )
    for is_goal in (False, True):
        ws = tmp_path / f"budget_{is_goal}"
        ws.mkdir()
        b_loop = _make_loop(ws)
        b_loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content="working",
            tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={})],
        ))
        b_loop.tools.get_definitions = MagicMock(return_value=[])
        b_loop.tools.execute = AsyncMock(return_value="ok")
        b_loop.settings_store.update(max_tool_iterations=2)
        runtime = b_loop.llm_runtime()
        req_ctx = (
            RequestContext(
                channel="cli", chat_id="direct", runtime=runtime,
                metadata={"original_command": "/goal"},
            )
            if is_goal
            else None
        )
        b_result = await b_loop._run_agent_loop(
            TranscriptInput(history=[], current_message=None),
            runtime=runtime,
            request_context=req_ctx,
        )
        assert b_result.final_content == expected_msg
        if is_goal:
            assert b_result.stop_reason == "max_iterations"
            assert b_loop.provider.chat_stream_with_retry.await_count == 3
            assert b_loop.provider.chat_stream_with_retry.await_args_list[-1].kwargs["tools"] is None


@pytest.mark.asyncio
async def test_stream_think_filter_and_retry_recovery(tmp_path):
    # 1. Think-only prefix streams cleanly without crashing
    ws1 = tmp_path / "think_prefix"
    ws1.mkdir()
    loop = _make_loop(ws1)
    deltas: list[str] = []
    endings: list[bool] = []

    async def chat_prefix(*, on_content_delta, **kwargs):
        await on_content_delta("<think>hidden")
        await on_content_delta("</think>Hello")
        return LLMResponse(content="<think>hidden</think>Hello", tool_calls=[], usage=None)

    loop.provider.chat_stream_with_retry = chat_prefix

    async def on_stream(delta: str) -> None:
        deltas.append(delta)

    async def on_stream_end(*, resuming: bool = False) -> None:
        endings.append(resuming)

    result = await loop._run_agent_loop(
        TranscriptInput(history=[], current_message=None),
        runtime=loop.llm_runtime(),
        events=output_events(on_stream=on_stream, on_stream_end=on_stream_end),
        streaming=True,
    )
    assert result.final_content == "Hello"
    assert deltas == ["Hello"]
    assert endings == [False]

    # 2. Split <think> tags (partial trailing prefix & complete trailing tag) are hidden
    for idx, (first_delta, second_delta) in enumerate([
        ("Hello <thin", "k>hidden</think>World"),
        ("Hello <think>", "hidden</think>World"),
    ]):
        ws = tmp_path / f"split_{idx}"
        ws.mkdir()
        s_loop = _make_loop(ws)
        s_deltas: list[str] = []

        async def chat_split(*, on_content_delta, _d1=first_delta, _d2=second_delta, **kwargs):
            await on_content_delta(_d1)
            await on_content_delta(_d2)
            return LLMResponse(content="Hello <think>hidden</think>World", tool_calls=[], usage=None)

        s_loop.provider.chat_stream_with_retry = chat_split

        async def on_s_stream(delta: str, _buf=s_deltas) -> None:
            _buf.append(delta)

        s_result = await s_loop._run_agent_loop(
            TranscriptInput(history=[], current_message=None),
            runtime=s_loop.llm_runtime(),
            events=output_events(on_stream=on_s_stream),
            streaming=True,
        )
        assert s_result.final_content == "Hello World"
        assert s_deltas == ["Hello", " World"]

    # 3. Retries think-only final response
    ws3 = tmp_path / "think_retry"
    ws3.mkdir()
    r_loop = _make_loop(ws3)
    call_count = {"n": 0}

    async def chat_retry(**kwargs):
        call_count["n"] += 1
        if call_count["n"] == 1:
            return LLMResponse(content="<think>hidden</think>", tool_calls=[], usage=None)
        return LLMResponse(content="Recovered answer", tool_calls=[], usage=None)

    r_loop.provider.chat_stream_with_retry = chat_retry
    r_result = await r_loop._run_agent_loop(
        TranscriptInput(history=[], current_message=None),
        runtime=r_loop.llm_runtime(),
    )
    assert r_result.final_content == "Recovered answer"
    assert call_count["n"] == 2


@pytest.mark.asyncio
async def test_retry_status_model_failure_and_turn_boundary_recovery(tmp_path):
    from nanobot.agent.runner import _PERSISTED_MODEL_ERROR_PLACEHOLDER

    # 1. Structured RetryStatusEvent emitted without legacy text
    ws1 = tmp_path / "retry_status"
    ws1.mkdir()
    bus = MessageBus()
    provider = MagicMock()
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.aclose = AsyncMock()
    provider.generation = GenerationSettings()
    captured: dict[str, object] = {}

    async def chat_retry_status(**kwargs):
        captured.update(kwargs)
        retry_status = kwargs["provider_context"].events.emit
        assert retry_status is not None
        await retry_status(RetryStatusEvent(
            state="waiting", attempt=1, max_attempts=4,
            error_kind="connection", next_retry_at=123.5,
        ))
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_retry_status
    loop = make_agent_loop(bus=bus, provider=provider, workspace=ws1, model="test-model")
    loop.tools.get_definitions = MagicMock(return_value=[])

    result = await loop._process_message(
        InboundMessage(channel="websocket", sender_id="user", chat_id="chat-a", content="hello"),
        ephemeral=True,
    )
    assert result is not None
    assert captured["provider_context"].events.accepts(RetryStatusEvent)
    outbound = [bus.outbound.get_nowait() for _ in range(bus.outbound_size)]
    assert [type(message.event) for message in outbound] == [
        ModelRequestEvent, RetryStatusEvent, ModelRequestEvent,
    ]
    retry = outbound[1].event
    assert isinstance(retry, RetryStatusEvent)
    assert retry.state == "waiting"
    assert all(message.chat_id == "chat-a" for message in outbound)

    # 2. Streaming turn returns structured model failure notice on 503
    ws2 = tmp_path / "fail_notice"
    ws2.mkdir()
    f_provider = MagicMock()
    f_provider.get_default_model.return_value = "test-model"
    f_loop = make_agent_loop(bus=MessageBus(), provider=f_provider, workspace=ws2, model="test-model")
    f_loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="503 service unavailable", finish_reason="error", error_status_code=503,
    ))
    f_loop.tools.get_definitions = MagicMock(return_value=[])
    f_result = await f_loop._process_message(
        InboundMessage(channel="feishu", sender_id="u1", chat_id="c1", content="hi"),
        on_stream=AsyncMock(),
        on_stream_end=AsyncMock(),
    )
    assert f_result is not None
    assert f_result.event == TurnFailureNotice("model", "server")
    assert f_result.content == ""

    # 3. SSRF soft block finalizes after streamed tool call
    ws3 = tmp_path / "ssrf_block"
    ws3.mkdir()
    s_provider = MagicMock()
    s_provider.get_default_model.return_value = "test-model"
    tool_call_resp = LLMResponse(
        content="checking metadata",
        tool_calls=[ToolCallRequest(
            id="call_ssrf",
            name="exec",
            arguments={"command": "curl http://169.254.169.254/latest/meta-data/"},
        )],
        usage=None,
    )
    responses = iter([
        tool_call_resp,
        LLMResponse(
            content="I cannot access private URLs. Please share the local file.",
            tool_calls=[],
            usage=None,
        ),
    ])

    async def chat_ssrf(*, on_content_delta, **kwargs):
        response = next(responses)
        await on_content_delta(response.content)
        return response

    s_provider.chat_stream_with_retry = AsyncMock(side_effect=chat_ssrf)
    s_loop = make_agent_loop(bus=MessageBus(), provider=s_provider, workspace=ws3, model="test-model")
    s_loop.tools.get_definitions = MagicMock(return_value=[])
    s_loop.tools.prepare_call = MagicMock(return_value=(None, {}, None))
    s_loop.tools.execute = AsyncMock(return_value=(
        "Error: Command blocked by safety guard (internal/private URL detected)"
    ))
    s_result = await s_loop._process_message(
        InboundMessage(channel="telegram", sender_id="u1", chat_id="c1", content="hi"),
        on_stream=AsyncMock(),
        on_stream_end=AsyncMock(),
    )
    assert s_result is not None
    assert s_result.content == "I cannot access private URLs. Please share the local file."
    assert isinstance(s_result.event, StreamedResponseEvent)

    # 4. Next turn after LLM 429 error preserves turn boundary via error placeholder
    ws4 = tmp_path / "turn_boundary"
    ws4.mkdir()
    b_provider = MagicMock()
    b_provider.get_default_model.return_value = "test-model"
    b_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="429 rate limit exceeded", finish_reason="error", error_status_code=429),
        LLMResponse(content="Recovered answer", tool_calls=[], usage=None),
    ])
    b_loop = make_agent_loop(bus=MessageBus(), provider=b_provider, workspace=ws4, model="test-model")
    b_loop.tools.get_definitions = MagicMock(return_value=[])

    first = await b_loop._process_message(
        InboundMessage(channel="cli", sender_id="user", chat_id="test", content="first question")
    )
    assert first is not None
    assert first.event == TurnFailureNotice("model", "rate_limit")
    assert first.content == ""

    session = b_loop.sessions.get_or_create("cli:test")
    assert [
        {key: value for key, value in message.items() if key in {"role", "content"}}
        for message in map(public_history_message, session.messages)
    ] == [
        {"role": "user", "content": "first question"},
        {"role": "assistant", "content": _PERSISTED_MODEL_ERROR_PLACEHOLDER},
    ]

    second = await b_loop._process_message(
        InboundMessage(channel="cli", sender_id="user", chat_id="test", content="second question")
    )
    assert second is not None
    assert second.content == "Recovered answer"

    request_messages = b_provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
    non_system = [message for message in request_messages if message.get("role") != "system"]
    assert non_system[0]["role"] == "user"
    assert "first question" in non_system[0]["content"]
    assert non_system[1]["role"] == "assistant"
    assert _PERSISTED_MODEL_ERROR_PLACEHOLDER in non_system[1]["content"]
    assert non_system[2]["role"] == "user"
    assert "second question" in non_system[2]["content"]


@pytest.mark.asyncio
async def test_subagent_max_iterations_announces_partial_incomplete_result(tmp_path, monkeypatch):
    bus = MessageBus()
    provider = MagicMock()
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.aclose = AsyncMock()
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="working",
        tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
    ))
    loop = make_agent_loop(
        workspace=tmp_path,
        bus=bus,
        provider=provider,
        model="test-model",
        max_tool_iterations=2,
    )
    mgr = loop.subagents

    async def fake_execute(self, **kwargs):
        return "tool result"

    monkeypatch.setattr("nanobot.agent.tools.filesystem.ListDirTool.execute", fake_execute)

    try:
        await mgr.spawn(
            task="do task",
            label="label",
            origin_channel="test",
            origin_chat_id="c1",
            runtime=LLMRuntime.capture(provider, "test-model", context_window_tokens=128_000),
        )
        await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)

        status = next(iter(mgr.statuses_for_session("test:c1").values()))
        assert status.state == "incomplete"
        assert status.stop_reason == "max_iterations"
        assert status.partial is True
        assert status.result == "working"
        notice = await asyncio.wait_for(bus.consume_inbound(), timeout=1)
        assert notice.metadata["subagent_state"] == "incomplete"
        assert notice.metadata["subagent_partial"] is True
        assert notice.metadata["subagent_output_chars"] == len("working")
        assert f"session_key: subagent:{status.task_id}" in notice.content
        assert "partial output from an unfinished task" in notice.content
        assert "working" not in notice.content
    finally:
        await loop.aclose()
