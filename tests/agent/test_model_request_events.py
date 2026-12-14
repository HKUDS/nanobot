from __future__ import annotations

import asyncio
from contextlib import nullcontext
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.context_governance import ContextWindowExceededError
from nanobot.agent.hook import AgentHook, AgentHookContext, CompositeHook
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.execution import execute_tool_calls
from nanobot.events import EventSink, ModelRequestEvent
from nanobot.providers.base import LLMResponse, LLMUsage, ToolCallRequest


def spec(provider, sink, **kwargs):
    tools = MagicMock()
    tools.get_definitions.return_value = []
    return make_run_spec(
        provider, initial_messages=[{"role": "user", "content": "hi"}],
        tools=tools, model="test-model", max_iterations=2,
        max_tool_result_chars=10000, events=sink, **kwargs,
    )


@pytest.mark.asyncio
async def test_request_lifecycle_ordering_cancellation_rejection_and_failure(monkeypatch):
    # 1. Started event arrives before runner finishes and cancellation is terminal
    events = []
    entered = asyncio.Event()
    block = asyncio.Event()

    async def publish(event):
        events.append(event)

    async def blocked_provider(**kwargs):
        entered.set()
        await block.wait()
        return LLMResponse(content="done")

    provider = MagicMock()
    provider.chat_stream_with_retry = blocked_provider
    task = asyncio.create_task(AgentRunner().run(spec(provider, EventSink(publish))))
    await asyncio.wait_for(entered.wait(), 2)
    assert not task.done()
    assert [e.phase for e in events if isinstance(e, ModelRequestEvent)] == ["started"]
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    requests = [e for e in events if isinstance(e, ModelRequestEvent)]
    assert [e.phase for e in requests] == ["started", "cancelled"]
    assert requests[0].request_id == requests[1].request_id
    assert [e.sequence for e in requests] == [1, 2]
    assert requests[1].usage is None

    # 2. Started event identifies exact response_input_ids across injected follow-ups
    requests = []
    pending = []

    async def publish_req(event):
        if isinstance(event, ModelRequestEvent):
            requests.append(event)

    def user(input_id, content):
        return {"role": "user", "content": content, "_meta": {"input_id": input_id}}

    async def drain():
        batch = pending.copy()
        pending.clear()
        return batch

    async def multi_turn_provider(*, messages, **kwargs):
        started = requests[-1]
        assert started.phase == "started"
        user_prompt = "\n".join(m["content"] for m in messages if m["role"] == "user")
        if len(requests) == 1:
            pending.extend([user("b", "second question"), user("c", "third question")])
            assert "second question" not in user_prompt
            assert started.response_input_ids == ("a",)
            return LLMResponse(content="first answer")
        assert "first question" in user_prompt  # Prior input is still context, not a response target.
        assert "second question" in user_prompt and "third question" in user_prompt
        assert started.response_input_ids == ("b", "c")
        return LLMResponse(content="follow-up answer")

    provider = MagicMock()
    provider.chat_stream_with_retry = multi_turn_provider
    run_spec = spec(provider, EventSink(publish_req), injection_callback=drain)
    run_spec.initial_messages = [user("a", "first question")]
    result = await AgentRunner().run(run_spec)
    assert [(event.phase, event.response_input_ids) for event in requests] == [
        ("started", ("a",)), ("completed", ()), ("started", ("b", "c")), ("completed", ()),
    ]
    answers = [m for m in result.messages if m["role"] == "assistant"]
    assert [m["_meta"]["response_input_ids"] for m in answers] == [["a"], ["b", "c"]]

    # 3. Context-window rejected prompt never starts a model request
    with monkeypatch.context() as mp:
        events = []
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda *_args, **_kwargs: (600, "test-counter"),
        )
        provider = MagicMock()
        provider.chat_stream_with_retry = AsyncMock()
        run_spec = spec(provider, EventSink(publish), context_window_tokens=1_624, max_tokens=100)
        run_spec.initial_messages = [{"role": "user", "content": "hi", "_meta": {"input_id": "a"}}]
        with pytest.raises(ContextWindowExceededError):
            await AgentRunner().run(run_spec)
        provider.chat_stream_with_retry.assert_not_awaited()
        assert not any(isinstance(event, ModelRequestEvent) for event in events)

    # 4. Error response and raised exception each emit one terminal failed event
    for response in (LLMResponse(content="error", finish_reason="error"), RuntimeError("failure")):
        events = []
        provider = MagicMock()
        provider.chat_stream_with_retry = AsyncMock(side_effect=[response])
        expected = pytest.raises(RuntimeError, match="failure") if isinstance(response, RuntimeError) else nullcontext()
        with expected:
            await AgentRunner().run(spec(provider, EventSink(publish)))
        requests = [e for e in events if isinstance(e, ModelRequestEvent)]
        assert [e.phase for e in requests] == ["started", "failed"], response
        assert requests[-1].usage is None

    # 5. Prepared request observers run before started event and provider, tolerating broken hooks
    order = []

    class Observer(AgentHook):
        async def before_model_request(self):
            order.append("observer")

    class BrokenObserver(AgentHook):
        async def before_model_request(self):
            raise RuntimeError("observation failed")

    async def publish_order(event):
        if isinstance(event, ModelRequestEvent):
            order.append(event.phase)

    async def ordered_provider(**kwargs):
        order.append("provider")
        return LLMResponse(content="done")

    provider = MagicMock()
    provider.chat_stream_with_retry = ordered_provider
    run_spec = spec(provider, EventSink(publish_order))
    run_spec.hook = CompositeHook([BrokenObserver(), Observer()])
    result = await AgentRunner().run(run_spec)
    assert result.final_content == "done"
    assert order == ["observer", "started", "provider", "completed"]

    # 6. Suppressed task cancellation before/after _invoke_model stops without orphan events
    events = []
    observer_calls = []

    class PreRequestObserver(AgentHook):
        async def before_model_request(self):
            observer_calls.append("observer")

    runner = AgentRunner()
    orig_prepare = runner.context_governor.prepare_request

    async def cancelling_prepare(*args, **kwargs):
        result = await orig_prepare(*args, **kwargs)
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        try:
            await asyncio.sleep(0)
        except asyncio.CancelledError:
            pass
        return result

    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    run_spec = spec(provider, EventSink(publish))
    run_spec.hook = PreRequestObserver()
    with monkeypatch.context() as mp:
        mp.setattr(runner.context_governor, "prepare_request", cancelling_prepare)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.create_task(runner.run(run_spec))
    provider.chat_stream_with_retry.assert_not_awaited()
    assert observer_calls == []
    assert [e.phase for e in events if isinstance(e, ModelRequestEvent)] == []

    post_events = []
    compaction_summary = AsyncMock()

    async def cancelling_publish(event):
        if isinstance(event, ModelRequestEvent):
            post_events.append(event.phase)
            if event.phase == "completed":
                task = asyncio.current_task()
                assert task is not None
                task.cancel()
                try:
                    await asyncio.sleep(0)
                except asyncio.CancelledError:
                    pass

    runner2 = AgentRunner()
    provider2 = MagicMock()
    provider2.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    with monkeypatch.context() as mp:
        mp.setattr(runner2.context_governor, "summarize_provider_compaction", compaction_summary)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.create_task(runner2.run(spec(provider2, EventSink(cancelling_publish))))
    compaction_summary.assert_not_awaited()
    assert post_events == ["started", "completed"]


@pytest.mark.asyncio
async def test_request_usage_streaming_recovery_bounding_and_missing_measurement():
    # 1. Completed request usage is visible while tool is still blocked
    events = []
    entered = asyncio.Event()
    release = asyncio.Event()
    usage = LLMUsage.reported(input_tokens=12, output_tokens=3)

    async def publish(event):
        events.append(event)

    async def blocked_tool(*args):
        entered.set()
        await release.wait()
        return "ok"

    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest("c", "tool", {})], usage=usage),
        LLMResponse(content="done", usage=usage),
    ])
    run_spec = spec(provider, EventSink(publish))
    run_spec.tools.prepare_call.return_value = (None, {}, None)
    run_spec.tools.execute = blocked_tool
    task = asyncio.create_task(AgentRunner().run(run_spec))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert not task.done()
        requests = [e for e in events if isinstance(e, ModelRequestEvent)]
        assert [e.phase for e in requests] == ["started", "completed"]
        assert requests[-1].usage == usage
        assert requests[-1].round_usages == (usage,)
    finally:
        release.set()
        await task
    requests = [e for e in events if isinstance(e, ModelRequestEvent)]
    assert [e.sequence for e in requests] == [1, 2, 3, 4]
    assert len({e.run_id for e in requests}) == 1
    assert requests[0].request_id != requests[2].request_id
    assert requests[-1].usage == usage + usage

    # 2. Live round usage folds recovery before tool finishes
    req_events = []
    entered = asyncio.Event()
    release = asyncio.Event()
    usages = [LLMUsage.reported(input_tokens=value, output_tokens=1) for value in (10, 20, 30)]

    async def publish_req(event):
        if isinstance(event, ModelRequestEvent):
            req_events.append(event)

    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest("bad", "", {})],
                    finish_reason="tool_calls", usage=usages[0]),
        LLMResponse(content=None, tool_calls=[ToolCallRequest("c", "tool", {})],
                    finish_reason="tool_calls", usage=usages[1]),
        LLMResponse(content="done", usage=usages[2]),
    ])
    run_spec = spec(provider, EventSink(publish_req))
    run_spec.tools.prepare_call.return_value = (None, {}, None)
    run_spec.tools.execute = blocked_tool
    task = asyncio.create_task(AgentRunner().run(run_spec))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert not task.done()
        completed = [event for event in req_events if event.phase == "completed"]
        assert completed[0].round_usages == (usages[0],)
        assert completed[-1].round_usages == (usages[0] + usages[1],)
        assert completed[-1].usage == usages[0] + usages[1]
    finally:
        release.set()
        result = await task
    assert req_events[-1].round_usages == tuple(result.round_usages)
    assert req_events[-1].usage == result.usage
    assert [u.input_tokens for u in result.round_usages] == [30, 30]

    # 3. Snapshots bound round_usages window (8) without losing cumulative usage
    events = []
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        *[LLMResponse(content=None, tool_calls=[ToolCallRequest(str(i), "tool", {})], usage=usage)
          for i in range(9)],
        LLMResponse(content="done", usage=usage),
    ])
    run_spec = spec(provider, EventSink(publish))
    run_spec.max_iterations = 10
    run_spec.tools.prepare_call.return_value = (None, {}, None)
    run_spec.tools.execute = AsyncMock(return_value="ok")
    result = await AgentRunner().run(run_spec)
    completed = [e for e in events if isinstance(e, ModelRequestEvent) and e.phase == "completed"]
    assert len(completed) == 10
    assert len(completed[-1].round_usages) == 8
    assert completed[-1].usage == result.usage
    assert len(result.round_usages) == 10

    # 4. Request without usage does not reuse previous request_usage measurement
    req_events = []
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest("c", "tool", {})], usage=usage),
        LLMResponse(content="done"),
    ])
    run_spec = spec(provider, EventSink(publish_req))
    run_spec.tools.prepare_call.return_value = (None, {}, None)
    run_spec.tools.execute = AsyncMock(return_value="ok")
    await AgentRunner().run(run_spec)
    completed = [event for event in req_events if event.phase == "completed"]
    assert completed[0].request_usage == usage
    assert completed[1].request_usage is None
    assert completed[1].usage == usage


@pytest.mark.asyncio
async def test_tool_call_progress_concurrency_and_cancellation():
    # 1. Individual concurrent tool emits end before blocked sibling
    emitted = []
    settled = []
    fast_finished = asyncio.Event()
    release = asyncio.Event()
    tools = MagicMock()
    tools.prepare_call.return_value = (None, {}, None)

    async def execute_concurrent(name, args):
        if name == "slow":
            await release.wait()
        return name

    tools.execute = execute_concurrent

    async def publish_concurrent(event):
        emitted.extend(event.tool_events or [])
        if any(e["call_id"] == "fast" and e["phase"] == "end" for e in event.tool_events or []):
            fast_finished.set()

    task = asyncio.create_task(execute_tool_calls(
        tools, [ToolCallRequest("slow", "slow", {}), ToolCallRequest("fast", "fast", {})],
        concurrent=True, external_lookup_counts={}, workspace_violation_counts={},
        hook=AgentProgressHook(EventSink(publish_concurrent)), context=AgentHookContext(0, []),
        on_settled=AsyncMock(side_effect=settled.extend),
    ))
    try:
        await asyncio.wait_for(fast_finished.wait(), 2)
        assert not task.done()
        assert not any(e["call_id"] == "slow" and e["phase"] == "end" for e in emitted)
    finally:
        release.set()
        await task
    assert [completed.result for completed in settled] == ["slow", "fast"]
    assert [(e["call_id"], e["phase"]) for e in emitted].count(("fast", "end")) == 1

    # 2. Tool cancellation closes started call without masking CancelledError
    emitted = []
    entered = asyncio.Event()
    tools = MagicMock()
    tools.prepare_call.return_value = (None, {}, None)

    async def execute_blocked(*args):
        entered.set()
        await asyncio.Event().wait()

    tools.execute = execute_blocked

    async def publish_cancel(event):
        emitted.extend(event.tool_events or [])
        if event.tool_events and event.tool_events[0]["phase"] == "error":
            raise RuntimeError("notification failure must not replace cancellation")

    task = asyncio.create_task(execute_tool_calls(
        tools, [ToolCallRequest("blocked", "blocked", {})], concurrent=False,
        external_lookup_counts={}, workspace_violation_counts={},
        hook=AgentProgressHook(EventSink(publish_cancel)), context=AgentHookContext(0, []),
    ))
    await asyncio.wait_for(entered.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert [event["phase"] for event in emitted] == ["start", "error"]


def test_model_requests_are_optional_for_non_webui_channels():
    from nanobot.bus.notification_delivery import notification_is_deliverable

    for channel in ("telegram", "slack", "cli", "discord"):
        assert not notification_is_deliverable(ModelRequestEvent, channel=channel, publish_lifecycle=True)
    assert notification_is_deliverable(ModelRequestEvent, channel="websocket", publish_lifecycle=True)
