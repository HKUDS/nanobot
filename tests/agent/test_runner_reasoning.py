"""Tests for AgentRunner reasoning extraction and emission.

Covers the three sources of model reasoning (dedicated ``reasoning_content``,
Anthropic ``thinking_blocks``, inline ``<think>``/``<thought>`` tags) plus
the streaming interaction: reasoning and answer streams are independent
channels, gated by ``context.streamed_reasoning`` rather than
``context.streamed_content``.
"""

from __future__ import annotations

import asyncio
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.runner import AgentRunner
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import LLMResponse, LLMUsage, ToolCallRequest
from nanobot.utils.progress_events import output_events

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


class _RecordingHook(AgentHook):
    def __init__(self) -> None:
        super().__init__()
        self.emitted: list[str] = []
        self.end_calls = 0

    async def emit_reasoning(self, reasoning_content: str | None) -> None:
        if reasoning_content:
            self.emitted.append(reasoning_content)

    async def emit_reasoning_end(self) -> None:
        self.end_calls += 1


class _StreamRecordingHook(_RecordingHook):
    def __init__(self) -> None:
        super().__init__()
        self.streamed: list[str] = []

    def wants_streaming(self) -> bool:
        return True

    async def on_stream(self, _ctx: AgentHookContext, delta: str) -> None:
        self.streamed.append(delta)


class _LifecycleRecordingHook(AgentHook):
    def __init__(self) -> None:
        super().__init__()
        self.events: list[str] = []

    def wants_streaming(self) -> bool:
        return True

    async def emit_reasoning(self, reasoning_content: str | None) -> None:
        if reasoning_content:
            self.events.append(f"reasoning:{reasoning_content}")

    async def emit_reasoning_end(self) -> None:
        self.events.append("reasoning_end")

    async def on_stream(self, _ctx: AgentHookContext, delta: str) -> None:
        self.events.append(f"content:{delta}")

    async def on_stream_end(self, _ctx: AgentHookContext, *, resuming: bool) -> None:
        self.events.append(f"stream_end:{resuming}")

    async def before_execute_tools(self, context: AgentHookContext) -> None:
        names = ",".join(call.name for call in context.tool_calls)
        self.events.append(f"local_tools:{names}")

    async def on_provider_tool_event(
        self,
        _context: AgentHookContext,
        event: dict[str, Any],
    ) -> None:
        self.events.append(f"hosted_tool:{event.get('phase')}")


class _BlockingReasoningEndHook(_LifecycleRecordingHook):
    def __init__(self) -> None:
        super().__init__()
        self.reasoning_end_started = asyncio.Event()
        self.release_reasoning_end = asyncio.Event()

    async def emit_reasoning_end(self) -> None:
        self.reasoning_end_started.set()
        await self.release_reasoning_end.wait()
        await super().emit_reasoning_end()


def _make_tools(execute_result: str | None = None) -> MagicMock:
    tools = MagicMock()
    tools.get_definitions.return_value = []
    if execute_result is not None:
        tools.execute = AsyncMock(return_value=execute_result)
    return tools


async def _run(chat_fn, hook: AgentHook, prompt: str = "q", max_iterations: int = 3, tools=None):
    provider = MagicMock()
    provider.chat_stream_with_retry = chat_fn
    return await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": prompt}],
        tools=tools or _make_tools(),
        model="test-model",
        max_iterations=max_iterations,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=hook,
    ))


@pytest.mark.asyncio
async def test_runner_reasoning_sources_and_streaming_dedup():
    # 1. Anthropic thinking_blocks
    async def thinking_blocks_resp(**kwargs):
        return LLMResponse(
            content="The answer is 42.",
            thinking_blocks=[
                {"type": "thinking", "thinking": "Let me analyze this step by step.", "signature": "sig1"},
                {"type": "thinking", "thinking": "After careful consideration.", "signature": "sig2"},
            ],
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=5, output_tokens=3),
        )

    hook = _RecordingHook()
    res = await _run(thinking_blocks_resp, hook, prompt="question")
    assert res.final_content == "The answer is 42."
    assert len(hook.emitted) == 1
    assert "Let me analyze this" in hook.emitted[0]
    assert "After careful consideration" in hook.emitted[0]

    # 2. Inline <think> extracted and stripped from answer
    async def inline_think_resp(**kwargs):
        return LLMResponse(
            content="<think>Let me think about this...\nThe answer is 42.</think>The answer is 42.",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=5, output_tokens=3),
        )

    hook = _RecordingHook()
    res = await _run(inline_think_resp, hook, prompt="what is the answer?")
    assert res.final_content == "The answer is 42."
    assert len(hook.emitted) == 1
    assert "Let me think about this" in hook.emitted[0]

    # 3. Dedicated reasoning_content wins over inline <think>, while <think> is still stripped
    async def prefer_reasoning_resp(**kwargs):
        return LLMResponse(
            content="<think>inline thinking</think>The answer.",
            reasoning_content="dedicated reasoning field",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=5, output_tokens=3),
        )

    hook = _RecordingHook()
    res = await _run(prefer_reasoning_resp, hook, prompt="question")
    assert res.final_content == "The answer."
    assert hook.emitted == ["dedicated reasoning field"]

    # 4. reasoning_content emitted even when answer was streamed
    async def streamed_answer_with_reasoning(*, on_content_delta=None, **kwargs):
        if on_content_delta:
            await on_content_delta("The ")
            await on_content_delta("answer.")
        return LLMResponse(
            content="The answer.",
            reasoning_content="step-by-step deduction",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=5, output_tokens=3),
        )

    shook = _StreamRecordingHook()
    res = await _run(streamed_answer_with_reasoning, shook, prompt="question")
    assert res.final_content == "The answer."
    assert shook.streamed == ["The ", "answer."]
    assert shook.emitted == ["step-by-step deduction"]

    # 5. Inline <think> already streamed is not double-emitted from final response
    async def streamed_inline_think(*, on_content_delta=None, **kwargs):
        if on_content_delta:
            await on_content_delta("<think>working...</think>")
            await on_content_delta("The answer.")
        return LLMResponse(
            content="<think>working...</think>The answer.",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=5, output_tokens=3),
        )

    reasoning_events: list[str] = []

    async def _progress(content: str, *, reasoning: bool = False, **_kwargs):
        if reasoning:
            reasoning_events.append(content)

    async def _stream(_content: str) -> None:
        pass

    phook = AgentProgressHook(output_events(on_progress=_progress, on_stream=_stream), streaming=True)
    res = await _run(streamed_inline_think, phook, prompt="question")
    assert res.final_content == "The answer."
    assert reasoning_events == ["working..."]

    # 6. One-shot reasoning_content emits delta and closes stream (end_calls == 1)
    async def one_shot_reasoning(**kwargs):
        return LLMResponse(
            content="answer",
            reasoning_content="hidden thought",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=5, output_tokens=3),
        )

    hook = _RecordingHook()
    res = await _run(one_shot_reasoning, hook)
    assert res.final_content == "answer"
    assert hook.emitted == ["hidden thought"]
    assert hook.end_calls == 1

    # 7. Native thinking deltas stream without post-hoc duplication from thinking_blocks
    async def native_thinking_stream(*, on_content_delta=None, on_thinking_delta=None, **kwargs):
        if on_thinking_delta:
            await on_thinking_delta("part1")
            await on_thinking_delta("part2")
        if on_content_delta:
            await on_content_delta("done")
        return LLMResponse(
            content="done",
            tool_calls=[],
            thinking_blocks=[{"type": "thinking", "thinking": "part1part2"}],
            usage=LLMUsage.reported(input_tokens=1, output_tokens=2),
        )

    shook = _StreamRecordingHook()
    res = await _run(native_thinking_stream, shook)
    assert res.final_content == "done"
    assert shook.emitted == ["part1", "part2"]

    # 8. Strips <thinking> tags from native thinking deltas
    async def tagged_native_thinking(*, on_content_delta=None, on_thinking_delta=None, **kwargs):
        if on_thinking_delta:
            await on_thinking_delta("<thinking")
            await on_thinking_delta(">Preparing final response")
            await on_thinking_delta("</thinking>")
        if on_content_delta:
            await on_content_delta("done")
        return LLMResponse(content="done", tool_calls=[], usage=None)

    shook = _StreamRecordingHook()
    res = await _run(tagged_native_thinking, shook)
    assert res.final_content == "done"
    assert shook.emitted == ["Preparing final response"]

    # 9. Ignores empty <thinking/> marker so final reasoning_content still emits
    async def empty_marker_then_reasoning(*, on_content_delta=None, on_thinking_delta=None, **kwargs):
        if on_thinking_delta:
            await on_thinking_delta("<thinking/>")
        if on_content_delta:
            await on_content_delta("done")
        return LLMResponse(
            content="done",
            reasoning_content="Preparing final response",
            tool_calls=[],
            usage=None,
        )

    shook = _StreamRecordingHook()
    res = await _run(empty_marker_then_reasoning, shook)
    assert res.final_content == "done"
    assert shook.emitted == ["Preparing final response"]


@pytest.mark.asyncio
async def test_runner_native_reasoning_lifecycle_order():
    # 1. Closes native reasoning before streaming answer
    async def reasoning_then_answer(*, on_content_delta=None, on_thinking_delta=None, **kwargs):
        if on_thinking_delta:
            await on_thinking_delta("inspect")
        if on_content_delta:
            await on_content_delta("done")
        return LLMResponse(content="done", tool_calls=[], usage=None)

    hook = _LifecycleRecordingHook()
    res = await _run(reasoning_then_answer, hook, max_iterations=1)
    assert res.final_content == "done"
    assert hook.events == [
        "reasoning:inspect",
        "reasoning_end",
        "content:done",
        "stream_end:False",
    ]

    # 2. Closes native reasoning before local tool execution
    responses = iter([
        LLMResponse(
            content="",
            finish_reason="tool_calls",
            tool_calls=[ToolCallRequest(id="call-1", name="list_dir", arguments={"path": "."})],
            usage=None,
        ),
        LLMResponse(content="done", tool_calls=[], usage=None),
    ])

    async def reasoning_then_local_tool(*, on_content_delta=None, on_thinking_delta=None, **kwargs):
        response = next(responses)
        if response.tool_calls:
            if on_thinking_delta:
                await on_thinking_delta("inspect")
        elif on_content_delta:
            await on_content_delta("done")
        return response

    hook = _LifecycleRecordingHook()
    res = await _run(
        reasoning_then_local_tool, hook, prompt="inspect", max_iterations=2,
        tools=_make_tools(execute_result="tool result"),
    )
    assert res.final_content == "done"
    assert hook.events == [
        "reasoning:inspect",
        "reasoning_end",
        "stream_end:True",
        "local_tools:list_dir",
        "content:done",
        "stream_end:False",
    ]

    # 3. Closes native reasoning before hosted tool event
    async def reasoning_then_hosted_tool(
        *, on_content_delta=None, on_thinking_delta=None, on_tool_call_delta=None, **kwargs
    ):
        if on_thinking_delta:
            await on_thinking_delta("search")
        if on_tool_call_delta:
            await on_tool_call_delta({
                "kind": "hosted_tool",
                "phase": "start",
                "call_id": "search-1",
                "name": "web_search",
                "arguments": {"query": "nanobot"},
            })
            await on_tool_call_delta({
                "kind": "hosted_tool",
                "phase": "end",
                "call_id": "search-1",
                "name": "web_search",
                "arguments": {"query": "nanobot"},
                "result": {"count": 1},
            })
        if on_content_delta:
            await on_content_delta("done")
        return LLMResponse(content="done", tool_calls=[], usage=None)

    hook = _LifecycleRecordingHook()
    res = await _run(reasoning_then_hosted_tool, hook, prompt="search", max_iterations=1)
    assert res.final_content == "done"
    assert hook.events == [
        "reasoning:search",
        "reasoning_end",
        "hosted_tool:start",
        "hosted_tool:end",
        "content:done",
        "stream_end:False",
    ]


@pytest.mark.asyncio
async def test_runner_native_reasoning_cancellation_settlement():
    # 1. Closes native reasoning when stream is cancelled mid-thinking
    reasoning_started = asyncio.Event()
    release_provider = asyncio.Event()

    async def cancelled_stream(*, on_thinking_delta=None, **kwargs):
        if on_thinking_delta:
            await on_thinking_delta("inspect")
        reasoning_started.set()
        await release_provider.wait()
        raise AssertionError("the cancelled provider call should not complete")

    hook = _LifecycleRecordingHook()
    task = asyncio.create_task(_run(cancelled_stream, hook, prompt="inspect", max_iterations=1))
    await reasoning_started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert hook.events == ["reasoning:inspect", "reasoning_end"]

    # 2. Settles in-flight emit_reasoning_end before propagating cancellation
    async def blocking_end_stream(*, on_content_delta=None, on_thinking_delta=None, **kwargs):
        if on_thinking_delta:
            await on_thinking_delta("inspect")
        if on_content_delta:
            await on_content_delta("done")
        raise AssertionError("the cancelled provider call should not complete")

    bhook = _BlockingReasoningEndHook()
    task = asyncio.create_task(_run(blocking_end_stream, bhook, prompt="inspect", max_iterations=1))
    await bhook.reasoning_end_started.wait()
    task.cancel()
    await asyncio.sleep(0)
    bhook.release_reasoning_end.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert bhook.events == ["reasoning:inspect", "reasoning_end"]
