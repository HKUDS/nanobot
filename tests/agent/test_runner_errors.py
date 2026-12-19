from __future__ import annotations

import json
import socket
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.tools import ToolResult
from nanobot.agent.tools.execution import execute_tool_calls
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.web import WebFetchTool
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


@pytest.mark.asyncio
async def test_tool_execution_error_hint_and_control_flow_propagation():
    # Does not duplicate an already-present error hint on ToolResult.error.
    error_hint = (
        "\n\n[Consider this result in the context of the user's goal "
        "and decide whether and how to proceed.]"
    )
    tools = SimpleNamespace(
        execute=AsyncMock(return_value=ToolResult.error("Error: boom" + error_hint)),
    )

    settled = []
    await execute_tool_calls(
        tools,
        [ToolCallRequest(id="call_1", name="list_dir", arguments={})],
        concurrent=False,
        external_lookup_counts={},
        workspace_violation_counts={},
        hook=AgentHook(),
        context=AgentHookContext(iteration=0, messages=[]),
        on_settled=AsyncMock(side_effect=settled.extend),
    )

    [completed] = settled
    assert completed.result == "Error: boom" + error_hint
    assert completed.result.count(error_hint) == 1
    assert completed.event["status"] == "error"

    # Control-flow BaseExceptions must propagate instead of being converted to tool errors.
    for control_error in (KeyboardInterrupt, SystemExit):
        async def execute(_name, _args, _exc=control_error):
            raise _exc("stop")

        control_tools = SimpleNamespace(
            get_definitions=lambda: [],
            execute=execute,
        )
        with pytest.raises(control_error):
            await execute_tool_calls(
                control_tools,
                [ToolCallRequest(id="call_1", name="list_dir", arguments={})],
                concurrent=False,
                external_lookup_counts={},
                workspace_violation_counts={},
                hook=AgentHook(),
                context=AgentHookContext(iteration=0, messages=[]),
            )


@pytest.mark.asyncio
async def test_runner_tool_error_recovery_and_result_classification():
    from nanobot.agent.runner import AgentRunner

    # 1) Tool exception is formatted with a single recovery hint and allows model recovery.
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="working",
            tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={})],
        ),
        LLMResponse(content="recovered", tool_calls=[]),
    ])
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(side_effect=RuntimeError("boom"))

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert provider.chat_stream_with_retry.await_count == 2
    assert result.stop_reason == "completed"
    assert result.error is None
    assert result.final_content == "recovered"
    assert result.tool_events == [
        {"name": "list_dir", "status": "error", "detail": "boom"}
    ]
    tool_message = next(message for message in result.messages if message.get("role") == "tool")
    error_hint = (
        "[Consider this result in the context of the user's goal "
        "and decide whether and how to proceed.]"
    )
    assert "Error: RuntimeError: boom" in tool_message["content"]
    assert tool_message["content"].count(error_hint) == 1

    # 2) Structured ToolResult.error is surfaced to the model for recovery.
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="working",
            tool_calls=[ToolCallRequest(id="call_1", name="read_file", arguments={"path": "x"})],
            usage=None,
        ),
        LLMResponse(content="used another path", tool_calls=[], usage=None),
    ])
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(return_value=ToolResult.error("Error: File not found: x"))

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "do task"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert provider.chat_stream_with_retry.await_count == 2
    assert result.final_content == "used another path"
    assert result.stop_reason == "completed"
    assert result.tool_events == [
        {"name": "read_file", "status": "error", "detail": "Error: File not found: x"}
    ]

    # 3) Successful exec output starting with "Error:" stays classified as status="ok".
    provider = MagicMock(spec=LLMProvider)

    async def chat_stream_exec(*, messages, **kwargs):
        if not any(msg.get("role") == "tool" for msg in messages):
            return LLMResponse(
                content="working",
                tool_calls=[
                    ToolCallRequest(id="call_1", name="exec", arguments={"command": "report"})
                ],
                usage=None,
            )
        return LLMResponse(content="done", usage=None)

    provider.chat_stream_with_retry = chat_stream_exec
    output = "Error: generated report successfully\n\nExit code: 0"
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(return_value=output)

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "run report"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.final_content == "done"
    assert result.stop_reason == "completed"
    assert result.tool_events == [
        {"name": "exec", "status": "ok", "detail": "Error: generated report successfully  Exit code: 0"}
    ]

    # 4) Mixed tool success + exception stays paired with calls in message order (#2943).
    provider = MagicMock(spec=LLMProvider)

    async def chat_stream_pair(*, messages, **kwargs):
        return LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(id="tc1", name="read_file", arguments={"path": "a"}),
                ToolCallRequest(id="tc2", name="exec", arguments={"cmd": "bad"}),
            ],
            usage=None,
        )

    provider.chat_stream_with_retry = chat_stream_pair
    call_idx = 0

    async def fake_execute(name, args, **kw):
        nonlocal call_idx
        call_idx += 1
        if call_idx == 2:
            raise RuntimeError("boom")
        return "file content"

    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(side_effect=fake_execute)

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "do stuff"}],
        tools=tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.stop_reason == "max_iterations"
    tool_msgs = [m for m in result.messages if m.get("role") == "tool"]
    assert len(tool_msgs) == 2
    assert tool_msgs[0]["tool_call_id"] == "tc1"
    assert tool_msgs[1]["tool_call_id"] == "tc2"
    asst_tc_idx = next(
        i for i, m in enumerate(result.messages)
        if m.get("role") == "assistant" and m.get("tool_calls")
    )
    tool_indices = [
        i for i, m in enumerate(result.messages) if m.get("role") == "tool"
    ]
    assert all(ti > asst_tc_idx for ti in tool_indices)


@pytest.mark.asyncio
async def test_runner_web_fetch_validation_and_ssrf_errors(monkeypatch):
    from nanobot.agent.runner import AgentRunner

    error_hint = (
        "[Consider this result in the context of the user's goal "
        "and decide whether and how to proceed.]"
    )
    cases = (
        ("invalid-url", "not-a-url", False),
        ("blocked-loopback", "http://127.0.0.1/admin", True),
    )

    for case_id, url, ssrf in cases:
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.security.network._allowed_networks", [])
            mp.setattr("nanobot.security.network.socket.getaddrinfo", MagicMock(
                return_value=[(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0))],
            ))
            http_client = MagicMock(side_effect=AssertionError("Rejected URLs must not reach HTTP"))
            mp.setattr("nanobot.agent.tools.web.httpx.AsyncClient", http_client)
            tools = ToolRegistry()
            tools.register(WebFetchTool())
            hook = AgentHook()
            error_hook = AsyncMock()
            success_hook = AsyncMock()
            mp.setattr(hook, "on_execute_tool_error", error_hook)
            mp.setattr(hook, "after_execute_tool", success_hook)
            provider = MagicMock(spec=LLMProvider)
            provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(content="fetching", tool_calls=[
                    ToolCallRequest(id="fetch_1", name="web_fetch", arguments={"url": url}),
                ]),
                LLMResponse(content="Unable to fetch this URL."),
            ])

            result = await AgentRunner().run(make_run_spec(provider,
                initial_messages=[{"role": "user", "content": f"Read {url}"}],
                tools=tools,
                model="test-model",
                max_iterations=2,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                hook=hook,
            ))

            assert result.stop_reason == "completed", case_id
            assert result.final_content == "Unable to fetch this URL.", case_id
            assert len(result.tool_events) == 1, case_id
            assert result.tool_events[0]["status"] == "error", case_id
            assert result.tools_used == [], case_id
            error_hook.assert_awaited_once()
            success_hook.assert_not_awaited()
            http_client.assert_not_called()
            raw_error = error_hook.await_args.args[-1]
            assert isinstance(raw_error, ToolResult) and raw_error.is_error, case_id
            raw_payload = json.loads(raw_error)
            assert raw_payload["url"] == url, case_id
            assert raw_payload["error"].startswith("URL validation failed:"), case_id

            assert provider.chat_stream_with_retry.await_count == 2, case_id
            next_request = provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
            tool_message = next(message for message in next_request if message.get("role") == "tool")
            assert tool_message["tool_call_id"] == "fetch_1", case_id
            content = tool_message["content"]
            assert content.startswith(str(raw_error) + "\n\n"), case_id
            assert json.JSONDecoder().raw_decode(content)[0] == raw_payload, case_id
            if ssrf:
                assert result.tool_events[0]["detail"].startswith("ssrf_violation:"), case_id
                assert "The URL safety check blocked this request" in content, case_id
                assert "Do not retry" in content, case_id
                assert "tools.ssrfWhitelist" in content, case_id
                assert error_hint not in content, case_id
            else:
                assert content.count(error_hint) == 1, case_id


@pytest.mark.asyncio
async def test_runner_provider_errors_blocked_finish_reasons_and_length_recovery():
    from nanobot.agent.runner import (
        _PERSISTED_MODEL_ERROR_PLACEHOLDER,
        AgentRunner,
    )

    # 1) finish_reason='error' must not pollute persisted assistant messages.
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="429 rate limit exceeded", finish_reason="error", tool_calls=[], usage=None,
    ))
    tools = MagicMock()
    tools.get_definitions.return_value = []

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "hello"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.stop_reason == "error"
    assert result.final_content is None
    assert result.error == "429 rate limit exceeded"
    assistant_msgs = [m for m in result.messages if m.get("role") == "assistant"]
    assert all("429" not in (m.get("content") or "") for m in assistant_msgs), (
        "Error content should not appear in session messages"
    )
    assert assistant_msgs[-1]["content"] == _PERSISTED_MODEL_ERROR_PLACEHOLDER

    # 2) Provider failure without reply classifies error kind and notifies error hooks.
    for content, status, kind in (
        ("HTTP 402 insufficient_quota", 402, "billing"),
        (None, None, "unknown"),
    ):
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content=content, finish_reason="error", error_status_code=status,
        ))
        hook = AgentHook()
        hook.after_iteration = AsyncMock()
        hook.on_error = AsyncMock()
        tools = MagicMock()
        tools.get_definitions.return_value = []

        result = await AgentRunner().run(make_run_spec(provider,
            initial_messages=[{"role": "user", "content": "hello"}],
            tools=tools,
            model="test-model",
            max_iterations=5,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=hook,
        ))

        assert result.stop_reason == "error", kind
        assert result.final_content is None, kind
        assert result.error == result.failure_error_kind == kind, kind
        for callback in (hook.after_iteration, hook.on_error):
            callback.assert_awaited_once()
            ctx = callback.await_args.args[0]
            assert ctx.error == kind and ctx.final_content is None

    # 3) Blocking finish reasons ignore any returned tool calls.
    for finish_reason, expected_stop_reason in (
        ("refusal", "completed"),
        ("content_filter", "completed"),
        ("error", "error"),
    ):
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content="Request blocked by provider policy.",
            finish_reason=finish_reason,
            tool_calls=[ToolCallRequest(id="call_1", name="exec", arguments={"command": "echo nope"})],
            usage=None,
        ))
        tools = MagicMock()
        tools.get_definitions.return_value = []
        tools.execute = AsyncMock(return_value="should not run")

        result = await AgentRunner().run(make_run_spec(provider,
            initial_messages=[{"role": "user", "content": "run a command"}],
            tools=tools,
            model="test-model",
            max_iterations=2,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))

        tools.execute.assert_not_awaited()
        assert result.stop_reason == expected_stop_reason, finish_reason
        assert result.tools_used == [], finish_reason
        if expected_stop_reason == "error":
            assert result.final_content is None, finish_reason
            assert result.error == "Request blocked by provider policy.", finish_reason
        else:
            assert result.final_content == "Request blocked by provider policy.", finish_reason
        assert not any(msg.get("role") == "tool" for msg in result.messages), finish_reason

    # 4) finish_reason='length' with truncated tool call routes to tool-call truncation recovery (#5133).
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="",
            finish_reason="length",
            tool_calls=[ToolCallRequest(id="call_1", name="exec", arguments={})],
            usage=None,
        ),
        LLMResponse(content="done", finish_reason="stop", tool_calls=[], usage=None),
    ])
    tools = MagicMock()
    tools.get_definitions.return_value = []

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "do a long task"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    user_msgs = [m.get("content") or "" for m in result.messages if m.get("role") == "user"]
    assert any("was NOT executed" in c and "exec" in c for c in user_msgs), (
        "expected a truncated-tool-call recovery message naming the dropped tool"
    )
    assert not any("<already_delivered_tail>" in c for c in user_msgs)
    assert all(
        (m.get("content") or "").strip()
        for m in result.messages
        if m.get("role") == "assistant"
    )
    assert result.final_content == "done"


@pytest.mark.asyncio
@pytest.mark.parametrize(("route", "model", "expected"), [
    ("custom", "glm-5.3", [32_768, 18_976]),
    ("zhipu", "glm-5.3", [57_820, 18_976]),
    ("test", "limited-output", [16_384, 16_384]),
])
async def test_default_budget_leaves_room_for_tool_arguments_after_reasoning(monkeypatch, route, model, expected):
    from agent.runner_helpers import failed_test_consolidator
    from nanobot.agent.runner import AgentRunner, AgentRunSpec
    from nanobot.config.schema import Config
    from nanobot.providers import registry
    from nanobot.utils.llm_runtime import LLMRuntime

    limited = registry.ProviderSpec(
        name="test", keywords=(), env_key="", request_apis=("chat_completions",),
        builtin_models=(registry.ProviderModelSpec(id="limited-output", max_output_tokens=16_384),),
    )
    monkeypatch.setattr(registry, "PROVIDERS", (*registry.PROVIDERS, limited))
    preset = Config.model_validate({"agents": {"defaults": {"provider": route, "model": model}}}).resolve_preset()
    provider = MagicMock(spec=LLMProvider)
    provider.generation = preset.to_generation_settings()
    tools = MagicMock()
    tools.get_definitions.return_value = [{"type": "function", "function": {"name": "apply_patch"}}]
    tools.execute = AsyncMock(return_value="patched")
    budgets = []
    estimates = iter([141_156, 180_000])
    monkeypatch.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain",
                        lambda *a, **kw: (next(estimates, 180_000), "test"))

    async def chat(*, max_tokens, messages, **kwargs):
        budgets.append(max_tokens)
        if messages[-1]["role"] == "tool":
            return LLMResponse(content="done")
        return LLMResponse(
            content=None, finish_reason="length" if max_tokens < 10_000 else "tool_calls",
            tool_calls=[ToolCallRequest(id="p", name="apply_patch", arguments={})],
        )

    provider.chat_stream_with_retry = chat
    result = await AgentRunner().run(AgentRunSpec(
        runtime=LLMRuntime.capture(provider, preset.model, context_window_tokens=200_000),
        initial_messages=[{"role": "user", "content": "review"}], tools=tools,
        consolidate_history=failed_test_consolidator, max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert result.final_content == "done"
    assert budgets == expected
    tools.execute.assert_awaited_once()


@pytest.mark.asyncio
async def test_runner_length_recovery_reasoning_tool_truncation_and_salvage():
    from nanobot.agent.runner import AgentRunner
    from nanobot.providers.base import GenerationSettings

    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(return_value="tool ok")

    # 1) Pure reasoning exhaustion steps down reasoning_effort to "low" without empty assistant turns,
    #    stays at "low" across consecutive empty-length turns, and restores original effort after a tool turn.
    provider = MagicMock(spec=LLMProvider)
    provider.generation = GenerationSettings(max_tokens=16_000, reasoning_effort="max")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="", reasoning_content="thought-1", finish_reason="length"),
        LLMResponse(content="", reasoning_content="thought-2", finish_reason="length"),
        LLMResponse(
            content=None,
            tool_calls=[ToolCallRequest(id="tc-1", name="inspect", arguments={})],
            finish_reason="tool_calls",
        ),
        LLMResponse(content="recovered answer", finish_reason="stop"),
    ])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "analyze sample"}],
        tools=tools,
        model="test-model",
        max_iterations=6,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert result.stop_reason == "completed"
    assert result.final_content == "recovered answer"
    efforts = [call.kwargs["reasoning_effort"] for call in provider.chat_stream_with_retry.await_args_list]
    assert efforts == ["max", "low", "low", "max"]
    user_msgs = [m.get("content") or "" for m in result.messages if m.get("role") == "user"]
    assert not any("<already_delivered_tail>" in c for c in user_msgs)
    assert any("Keep reasoning brief" in c for c in user_msgs)
    # No empty assistant turn without tool_calls was persisted
    assert not any(
        m.get("role") == "assistant" and not m.get("tool_calls") and not (m.get("content") or "").strip()
        for m in result.messages
    )

    # 2) Truncated tool call with visible preamble preserves preamble in history, names dropped tool,
    #    and does not glue the aborted preamble into the retry's final_content
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="Writing report now.",
            finish_reason="length",
            tool_calls=[ToolCallRequest(id="tc-big", name="write_file", arguments={"path": "r.md"})],
        ),
        LLMResponse(content="Done in smaller chunks.", finish_reason="stop"),
    ])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "write big report"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert result.stop_reason == "completed"
    assert result.final_content == "Done in smaller chunks."
    user_msgs = [m.get("content") or "" for m in result.messages if m.get("role") == "user"]
    assert any("write_file" in c and "was NOT executed" in c for c in user_msgs)

    # 3) Exhausting length continuations preserves already-collected parts even if terminal turn is blank
    for terminal_finish in ("stop", "length"):
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content="part1 ", finish_reason="length"),
            LLMResponse(content="part2 ", finish_reason="length"),
            LLMResponse(content="part3", finish_reason="length"),
            LLMResponse(content="", finish_reason=terminal_finish),
        ])
        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "long output"}],
            tools=tools,
            model="test-model",
            max_iterations=6,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))
        assert result.stop_reason == "completed", terminal_finish
        assert result.error is None, terminal_finish
        assert result.final_content == "part1 part2 part3", terminal_finish
        assert provider.chat_stream_with_retry.await_count == 4, terminal_finish

    # 4) Budget-exhausted finalization retries once with reasoning_effort="low" when reasoning exhausts output
    provider = MagicMock(spec=LLMProvider)
    provider.generation = GenerationSettings(max_tokens=16_000, reasoning_effort="max")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content=None,
            tool_calls=[ToolCallRequest(id="tc-work", name="inspect", arguments={})],
            finish_reason="tool_calls",
        ),
        LLMResponse(content="", reasoning_content="burned finalization budget", finish_reason="length"),
        LLMResponse(content="Final concise summary.", finish_reason="stop"),
    ])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "inspect and summarize"}],
        tools=tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        finalize_on_max_iterations=True,
    ))
    assert result.stop_reason == "max_iterations"
    assert result.final_content == "Final concise summary."
    fin_efforts = [call.kwargs["reasoning_effort"] for call in provider.chat_stream_with_retry.await_args_list]
    assert fin_efforts == ["max", "max", "low"]

    # 5) Mid-continuation empty reasoning exhaustion preserves stream continuity and tail anchor
    stream_continues: list[bool] = []

    class _ContinueHook(AgentHook):
        def wants_streaming(self) -> bool:
            return True

        async def on_stream_end(self, context, *, resuming: bool) -> None:
            if resuming:
                stream_continues.append(context.stream_continues_current_message)

    provider = MagicMock(spec=LLMProvider)
    provider.generation = GenerationSettings(max_tokens=16_000, reasoning_effort="max")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="part1 ", finish_reason="length"),
        LLMResponse(content="", reasoning_content="burned continuation budget", finish_reason="length"),
        LLMResponse(content="part2", finish_reason="stop"),
    ])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "write long answer"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=_ContinueHook(),
    ))
    assert result.stop_reason == "completed"
    assert result.final_content == "part1 part2"
    assert stream_continues == [True, True]
    mid_efforts = [call.kwargs["reasoning_effort"] for call in provider.chat_stream_with_retry.await_args_list]
    assert mid_efforts == ["max", "max", "low"]
    third_req_msgs = provider.chat_stream_with_retry.await_args_list[2].kwargs["messages"]
    assert "<already_delivered_tail>\npart1 \n</already_delivered_tail>" in third_req_msgs[-1]["content"]
    assert "Keep reasoning brief" in third_req_msgs[-1]["content"]

    # 6) Blank stop terminal turn after length_recovery_parts still runs goal continuation_callback
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="part1 ", finish_reason="length"),
        LLMResponse(content="part2 ", finish_reason="length"),
        LLMResponse(content="part3", finish_reason="length"),
        LLMResponse(content="", finish_reason="stop"),
        LLMResponse(content="goal continued", finish_reason="stop"),
    ])
    continuation_cb = AsyncMock(side_effect=["Continue goal.", None])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "run goal"}],
        tools=tools,
        model="test-model",
        max_iterations=6,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        continuation_callback=continuation_cb,
    ))
    assert continuation_cb.await_count == 2
    assert result.final_content == "goal continued"

    # 7) Truncated tool call clears prior length_recovery_parts and steps down on repeated reasoning pressure
    provider = MagicMock(spec=LLMProvider)
    provider.generation = GenerationSettings(max_tokens=16_000, reasoning_effort="max")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="stale prefix ", finish_reason="length"),
        LLMResponse(
            content="",
            reasoning_content="heavy thinking before tool",
            finish_reason="length",
            tool_calls=[ToolCallRequest(id="tc-big", name="write_file", arguments={})],
        ),
        LLMResponse(content="clean retry result", finish_reason="stop"),
    ])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "write file"}],
        tools=tools,
        model="test-model",
        max_iterations=5,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert result.final_content == "clean retry result"
    tc_efforts = [call.kwargs["reasoning_effort"] for call in provider.chat_stream_with_retry.await_args_list]
    assert tc_efforts == ["max", "max", "low"]
