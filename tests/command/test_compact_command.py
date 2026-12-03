import asyncio
import json
import sqlite3
import threading
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop, run_session

from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import CommandResultEvent, ContextCompactionEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.command.builtin import cmd_compact, cmd_stop
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext
from nanobot.providers.base import GenerationSettings, LLMResponse, ProviderConversationState
from nanobot.runtime_context import public_history_message
from nanobot.session.history_visibility import is_hidden_history_message


@pytest.fixture
async def loop(tmp_path):
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = True
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="Portable checkpoint.",
        finish_reason="stop",
    ))
    loop = make_agent_loop(
        bus=bus,
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        context_window_tokens=128_000,
    )
    loop.tools.get_definitions = MagicMock(return_value=[])
    loop.commands.exact("/summarize", cmd_compact, session_queue=True)
    try:
        yield loop
    finally:
        await loop.aclose()


async def test_compact_session_io_runs_outside_event_loop(loop, monkeypatch) -> None:
    key = "cli:test"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "summarize this conversation")
    session.provider_state = ProviderConversationState(
        kind="openai_responses", provider="openai:test", model="test-model",
        version=1, payload={"items": []},
    )
    loop.sessions.save(session)

    event_loop_thread = threading.get_ident()
    calls = []

    def observe(name, operation):
        def checked(*args, **kwargs):
            assert threading.get_ident() != event_loop_thread
            calls.append(name)
            return operation(*args, **kwargs)
        return checked

    for name in ("load", "save"):
        monkeypatch.setattr(loop.sessions._store, name, observe(name, getattr(loop.sessions._store, name)))

    msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/compact")
    await loop.commands.dispatch(CommandContext(
        msg=msg, session=None, key=key, raw="/compact", loop=loop,
    ))

    assert "load" in calls and "save" in calls
    monkeypatch.undo()
    assert loop.sessions.get_or_create(key).provider_state is None


async def test_compact_lock_contention_keeps_heartbeat_running(loop) -> None:
    key = "cli:test"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "summarize this conversation")
    loop.sessions.save(session)

    msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/compact")
    blocker = sqlite3.connect(loop.sessions._store.path)
    blocker.execute("BEGIN IMMEDIATE")
    task = asyncio.create_task(loop.commands.dispatch(CommandContext(
        msg=msg, session=session, key=key, raw="/compact", loop=loop,
    )))
    try:
        for _ in range(5):
            await asyncio.sleep(0.01)
            assert not task.done(), "compaction must wait for storage without blocking the loop"
    finally:
        blocker.rollback()
        blocker.close()
        await asyncio.wait_for(task, timeout=2)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["/compact", " /COMPACT@nanobot ", "/summarize"])
async def test_compact_emits_one_lifecycle_and_keeps_the_session(loop, command) -> None:
    bus = loop.bus
    session = loop.sessions.get_or_create("cli:test")
    session.add_message("user", "important question")
    session.add_message("assistant", "important answer")
    session.provider_state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="test-model",
        version=1,
        payload={"items": []},
    )
    loop.sessions.save(session)

    msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content=command)
    response = await loop._process_message(msg, runtime=loop.llm_runtime())

    assert response is None
    assert bus.outbound_size == 2
    started = bus.outbound.get_nowait().event
    completed = bus.outbound.get_nowait().event
    assert isinstance(started, ContextCompactionEvent)
    assert isinstance(completed, ContextCompactionEvent)
    assert started.phase == "started"
    assert completed.phase == "succeeded"
    assert started.compaction_id == completed.compaction_id
    assert started.reason == completed.reason == "manual"
    assert started.notify is True
    assert completed.notify is True

    loop.sessions.invalidate("cli:test")
    reloaded = loop.sessions.get_or_create("cli:test")
    assert reloaded.provider_state is None
    assert reloaded.messages[:-1] == session.messages
    assert is_hidden_history_message(reloaded.messages[-1])
    assert reloaded.last_archived == 2
    assert reloaded.get_history() == []
    assert reloaded.metadata["_last_summary"]["text"] == "Portable checkpoint."
    assert len(loop.consolidator.store.read_unprocessed_history(0)) == 1

    response = await loop._process_message(msg, runtime=loop.llm_runtime())
    assert message_text(response) == "Nothing to compact."
    assert bus.outbound_size == 0
    loop.provider.chat_stream_with_retry.assert_awaited_once()


@pytest.mark.parametrize("over_budget", [False, True], ids=["fits", "needs-compaction"])
async def test_next_message_after_failed_compact_uses_normal_budget(loop, over_budget) -> None:
    key = "cli:compact-retry"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "Remember the archive policy.")
    session.add_message("assistant", "Noted.")
    loop.sessions.save(session)

    def estimate(messages, _tools, _model):
        has_history = any(m.get("content") == "Noted." for m in messages)
        new_question = "My new question" in str(messages[-1].get("content"))
        return (150_000 if over_budget and has_history and new_question else 100), "test-counter"

    loop.provider.estimate_prompt_tokens.side_effect = estimate
    loop.provider.chat_stream_with_retry.side_effect = [
        LLMResponse(content=None, finish_reason="error"),
        *([LLMResponse(content="The archive policy was discussed.")] if over_budget else []),
        LLMResponse(content="The answer to the new question."),
    ]
    command = InboundMessage(channel="cli", sender_id="user", chat_id="compact-retry", content="/compact")
    await loop._process_message(command, runtime=loop.llm_runtime())
    phases = [loop.bus.outbound.get_nowait().event.phase for _ in range(loop.bus.outbound_size)]
    assert phases == ["started", "failed"]
    assert loop.consolidator.store.read_unprocessed_history(0) == []

    response = await loop.process_direct("My new question", session_key=key)

    assert message_text(response) == "The answer to the new question."
    calls = loop.provider.chat_stream_with_retry.await_args_list
    assert len(calls) == (3 if over_budget else 2)
    answer_messages = calls[-1].kwargs["messages"]
    assert "My new question" in answer_messages[-1]["content"]
    if over_budget:
        assert "The archive policy was discussed." in answer_messages[0]["content"]
    else:
        assert "Remember the archive policy." in str(answer_messages)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("trigger", "summary"),
    [
        ("manual", "The checkpoint inspection is complete."),
        ("idle", "(nothing)"),
    ],
)
async def test_compacted_session_waits_for_new_input_without_continuation(
    loop, trigger, summary,
) -> None:
    key = "cli:checkpoint-resume"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "Inspect the checkpoint")
    session.add_message("assistant", "Inspection complete.")
    if trigger == "idle":
        loop.settings_store.update(session_ttl_minutes=15)
        session.updated_at = datetime.now() - timedelta(minutes=20)
    loop.sessions.save(session)
    loop.provider.estimate_prompt_tokens.return_value = (100, "test")
    loop.provider.chat_stream_with_retry.return_value = LLMResponse(content=summary)

    if trigger == "manual":
        await loop._process_message(
            InboundMessage(channel="cli", sender_id="user", chat_id="checkpoint-resume",
                           content="/compact"),
            runtime=loop.llm_runtime(),
        )
    else:
        await loop.auto_compact._archive(key, runtime=loop.llm_runtime())

    loop.sessions.invalidate(key)
    loop.auto_compact._summaries.clear()
    reloaded = loop.sessions.get_or_create(key)
    assert reloaded.metadata["_last_summary"]["text"] == summary
    assert reloaded.last_archived == 2
    assert reloaded.get_history() == []
    loop.provider.chat_stream_with_retry.assert_awaited_once()
    assert loop.bus.inbound_size == 0

    loop.provider.chat_stream_with_retry.reset_mock()
    loop.provider.chat_stream_with_retry.return_value = LLMResponse(content="Hello!")
    response = await loop.process_direct("hi", session_key=key)
    assert message_text(response) == "Hello!"
    loop.provider.chat_stream_with_retry.assert_awaited_once()
    sent = loop.provider.chat_stream_with_retry.call_args.kwargs["messages"]
    assert [message["role"] for message in sent] == ["system", "user"]
    expected_summary = reloaded.metadata["_last_summary"] if summary != "(nothing)" else None
    assert sent[0]["content"] == loop.context.build_system_prompt(
        channel="cli", session_summary=expected_summary, has_cron=False,
    )
    assert sent[1]["content"].startswith("hi\n\n")
    assert f"Current project (JSON path): {json.dumps(str(loop.workspace.resolve()), ensure_ascii=False)}" in sent[1]["content"]

    loop.sessions.invalidate(key)
    resumed = loop.sessions.get_or_create(key)
    assert resumed.get_history(include_runtime_context=False) == [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "Hello!"},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_commands", [False, True])
async def test_empty_compact_explains_noop_and_does_not_schedule_idle_archive(
    loop, legacy_commands,
) -> None:
    key = "websocket:test"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "already archived")
    session.add_message("assistant", "old answer")
    session.last_archived = 2
    if legacy_commands:
        session.add_message("user", "/compact", _command=True)
        session.add_message("assistant", "Nothing to compact.", _command=True)
    session.updated_at = datetime.now() - timedelta(minutes=30)
    loop.sessions.save(session)
    completions = []
    loop.bus.subscribe(completions.append, TurnCompleted)

    await run_session(loop, InboundMessage(
        channel="websocket", sender_id="user", chat_id="test", content="/compact",
        metadata={"webui_turn_id": "compact-turn"},
    ))

    assert loop.bus.outbound_size == 1
    receipt = loop.bus.outbound.get_nowait()
    assert isinstance(receipt.event, CommandResultEvent)
    assert receipt.event.command == "/compact" and message_text(receipt) == "Nothing to compact."
    assert len(completions) == 1
    assert completions[0].context.metadata["webui_turn_id"] == "compact-turn"
    loop.sessions.invalidate(key)
    reloaded = loop.sessions.get_or_create(key)
    assert reloaded.messages == session.messages
    assert reloaded.last_archived == 2
    assert loop.consolidator.store.read_unprocessed_history(0) == []

    loop.settings_store.update(session_ttl_minutes=1)
    assert loop.auto_compact._is_expired(reloaded.updated_at)
    schedule = MagicMock()
    await loop.auto_compact.check_expired(schedule, loop.runtime_for_session)
    schedule.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["/COMPACT@nanobot", "/summarize"])
async def test_compact_during_active_turn_waits_for_the_session_lock(loop, command) -> None:
    key = "websocket:test"
    msg = InboundMessage(
        channel="websocket", sender_id="user", chat_id="test", content=command,
    )
    lock = loop._get_session_lock(key)
    async with lock:
        await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)
        tasks = list(loop._active_tasks[key])
        assert len(tasks) == 1
        await asyncio.sleep(0)
        assert not tasks[0].done()
        assert loop.bus.outbound_size == 0
        session = loop.sessions.get_or_create(key)
        session.add_message("user", "active turn question")
        session.add_message("assistant", "active turn answer")
        loop.sessions.save(session)

    await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)
    assert loop.bus.outbound_size == 2
    assert loop.sessions.get_or_create(key).last_archived == 2
    loop.provider.chat_stream_with_retry.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["/compact", "/summarize"])
async def test_stop_completes_a_compact_command_waiting_for_the_session_lock(loop, command) -> None:
    key = "websocket:test"
    msg = InboundMessage(
        channel="websocket", sender_id="user", chat_id="test", content=command,
        metadata={"webui_turn_id": "queued-compact"},
    )
    completions = []
    loop.bus.subscribe(completions.append, TurnCompleted)
    async with loop._get_session_lock(key):
        await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)
        reply = await cmd_stop(CommandContext(
            msg=msg, session=None, key=key, raw="/stop", loop=loop,
        ))
    assert message_text(reply) == "Stopped."
    assert len(completions) == 1
    assert completions[0].context.metadata["webui_turn_id"] == "queued-compact"


@pytest.mark.asyncio
@pytest.mark.parametrize("command_text", ["/compact", "/summarize"])
async def test_compact_is_a_fifo_barrier_during_an_active_turn(loop, command_text) -> None:
    key = "cli:test"
    started = asyncio.Event()
    release = asyncio.Event()
    requests = []
    compacted_history = []
    compact = loop.consolidator.compact_idle_session

    async def capture_compaction(*args, **kwargs):
        compacted_history.extend(
            dict(message) for message in loop.sessions.get_or_create(key).messages
        )
        return await compact(*args, **kwargs)

    loop.consolidator.compact_idle_session = capture_compaction

    async def chat(*, messages, **kwargs):
        requests.append([dict(message) for message in messages])
        if len(requests) == 1:
            started.set()
            await release.wait()
        return LLMResponse(content="answer", finish_reason="stop")

    loop.provider.chat_stream_with_retry = chat
    task = asyncio.create_task(run_session(loop, InboundMessage(
        channel="cli", sender_id="u", chat_id="test", content="initial question",
    )))
    try:
        # Include cold context initialization and durable commits on slower CI disks.
        await asyncio.wait_for(started.wait(), timeout=30)
        (await loop._enqueue_session_message(InboundMessage(
            channel="cli", sender_id="u", chat_id="test", content="before compaction",
        )))
        command = InboundMessage(channel="cli", sender_id="u", chat_id="test", content=command_text)
        await loop._dispatch_command_inline(command, command.content, loop.commands.dispatch)
        (await loop._enqueue_session_message(InboundMessage(
            channel="cli", sender_id="u", chat_id="test", content="after compaction",
        )))
        release.set()
        await asyncio.wait_for(task, timeout=30)
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert [public_history_message(message)["content"] for message in compacted_history if message["role"] == "user"] == [
        "initial question", "before compaction",
    ]
    assert all(command_text != message.get("content") for request in requests for message in request)
    assert "after compaction" in str(requests[-1])
    events = [loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound_size)]
    assert [event.phase for event in events if isinstance(event, ContextCompactionEvent)] == [
        "started", "succeeded",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("command_text", ["/compact", "/summarize"])
async def test_stop_completes_compact_queued_behind_an_active_turn(loop, command_text) -> None:
    key = "websocket:test"
    started = asyncio.Event()

    async def chat(**kwargs):
        started.set()
        await asyncio.Event().wait()

    loop.provider.chat_stream_with_retry = chat
    completions = []
    loop.bus.subscribe(completions.append, TurnCompleted)
    (await loop._enqueue_session_message(InboundMessage(
        channel="websocket", sender_id="u", chat_id="test", content="question",
    )))
    task = next(iter(loop._active_tasks[key]))
    await asyncio.wait_for(started.wait(), timeout=5)
    command = InboundMessage(
        channel="websocket", sender_id="u", chat_id="test", content=command_text,
        metadata={"webui_turn_id": "queued-compact"},
    )
    await loop._dispatch_command_inline(command, command.content, loop.commands.dispatch)
    await cmd_stop(CommandContext(msg=command, session=None, key=key, raw="/stop", loop=loop))

    assert task.cancelled()
    assert sum(
        event.context.metadata.get("webui_turn_id") == "queued-compact" for event in completions
    ) == 1
    assert key not in loop._pending_queues


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["/compact", "/summarize"])
async def test_stop_finishes_inflight_compaction_as_cancelled(loop, command) -> None:
    key = "websocket:test"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "important question")
    session.add_message("assistant", "important answer")
    loop.sessions.save(session)
    entered = asyncio.Event()

    async def wait_for_cancel(**_kwargs):
        entered.set()
        await asyncio.Event().wait()

    loop.provider.chat_stream_with_retry.side_effect = wait_for_cancel
    completions = []
    loop.bus.subscribe(completions.append, TurnCompleted)
    msg = InboundMessage(
        channel="websocket", sender_id="user", chat_id="test", content=command,
        metadata={"webui_turn_id": "compact-turn"},
    )
    (await loop._enqueue_session_message(msg))
    task = next(iter(loop._active_tasks[key]))
    await asyncio.wait_for(entered.wait(), timeout=5)

    reply = await cmd_stop(CommandContext(
        msg=msg, session=session, key=key, raw="/stop", loop=loop,
    ))

    assert message_text(reply) == "Stopped."
    assert task.cancelled()
    assert len(completions) == 1
    assert completions[0].context.metadata["webui_turn_id"] == "compact-turn"
    events = [loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound_size)]
    assert all(isinstance(event, ContextCompactionEvent) for event in events)
    assert [event.phase for event in events] == ["started", "cancelled"]
    assert [event.reason for event in events] == ["manual", "manual"]
    assert events[0].compaction_id == events[1].compaction_id
    loop.sessions.invalidate(key)
    reloaded = loop.sessions.get_or_create(key)
    assert reloaded.messages == session.messages
    assert reloaded.last_archived == 0
    assert reloaded.get_history() == session.get_history()


@pytest.mark.asyncio
async def test_idle_and_manual_compact_share_persisted_checkpoint(loop) -> None:
    loop.provider.estimate_prompt_tokens.return_value = (100, "test")
    key = "cli:test"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "large tool turn")
    for i in range(20):
        session.add_message("assistant", "", tool_calls=[{
            "id": f"tool-{i}", "type": "function",
            "function": {"name": "exec", "arguments": "{}"},
        }])
        session.add_message("tool", "x" * 10_000, tool_call_id=f"tool-{i}")
    session.add_message("assistant", "done")
    loop.sessions.save(session)
    runtime = loop.llm_runtime()
    await loop.consolidator.compact_idle_session(key, runtime=runtime)
    assert loop.sessions.get_or_create(key).get_history() == []

    await loop._process_message(
        InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/compact"),
        runtime=runtime,
    )
    loop.provider.chat_stream_with_retry.assert_awaited_once()
    assert loop.bus.outbound_size == 0
    loop.sessions.invalidate(key)
    reloaded = loop.sessions.get_or_create(key)
    assert len(reloaded.messages) == 43
    assert is_hidden_history_message(reloaded.messages[-1])
    assert reloaded.get_history() == []
    assert reloaded.metadata["_last_summary"]["text"] == "Portable checkpoint."

    reloaded = await loop.sessions.state.get(key)
    reloaded.add_message("user", "next question")
    reloaded.add_message("assistant", "next answer")
    await loop.sessions.state.finish_turn(reloaded)
    await loop.consolidator.compact_idle_session(key, runtime=runtime)
    loop.sessions.invalidate(key)
    reloaded = loop.sessions.get_or_create(key)
    assert reloaded.get_history() == []
