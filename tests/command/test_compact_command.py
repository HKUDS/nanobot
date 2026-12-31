import asyncio
import json
import sqlite3
import threading
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path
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
from nanobot.context_sources import PromptSourcesEvent
from nanobot.providers.base import (
    SYNTHETIC_USER_CONTENT,
    GenerationSettings,
    LLMResponse,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.runtime_context import public_history_message
from nanobot.sdk.clients import RuntimeClient
from nanobot.session.history_visibility import is_hidden_history_message


@asynccontextmanager
async def _make_loop(workspace: Path, *, context_window_tokens: int = 128_000):
    workspace.mkdir(parents=True, exist_ok=True)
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
        workspace=workspace,
        model="test-model",
        context_window_tokens=context_window_tokens,
    )
    loop.tools.get_definitions = MagicMock(return_value=[])
    loop.commands.exact("/summarize", cmd_compact, session_queue=True)
    try:
        yield loop
    finally:
        await loop.aclose()


async def _seed_session(loop, session) -> None:
    def commit() -> None:
        loop.sessions._store.save(session)
        loop.sessions.state._publish(session)

    await loop.sessions.state._execute(session.key, commit)


def _reset_loop(loop) -> None:
    while not loop.bus.inbound.empty():
        loop.bus.inbound.get_nowait()
    while not loop.bus.outbound.empty():
        loop.bus.outbound.get_nowait()
    provider = loop.runtime_resolver.runtime.provider
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = True
    provider.estimate_prompt_tokens = MagicMock(return_value=(100, "test"))
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="Portable checkpoint.",
        finish_reason="stop",
    ))
    loop.settings_store.update(session_ttl_minutes=0)
    history_file = loop.consolidator.store.history_file
    if history_file.exists():
        history_file.unlink()


async def test_compact_session_io_thread_offload_and_lock_contention(tmp_path, monkeypatch) -> None:
    async with _make_loop(tmp_path / "io_and_lock") as loop:
        key = "cli:io-thread"
        session = loop.sessions.get_or_create(key)
        session.add_message("user", "summarize this conversation")
        session.provider_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="test-model",
            version=1,
            payload={"items": []},
        )
        await _seed_session(loop, session)

        event_loop_thread = threading.get_ident()
        calls: list[str] = []

        def observe(name, operation):
            def checked(*args, **kwargs):
                assert threading.get_ident() != event_loop_thread
                calls.append(name)
                return operation(*args, **kwargs)
            return checked

        with monkeypatch.context() as mp:
            for name in ("load", "save"):
                mp.setattr(loop.sessions._store, name, observe(name, getattr(loop.sessions._store, name)))
            msg = InboundMessage(channel="cli", sender_id="user", chat_id="io-thread", content="/compact")
            await loop.commands.dispatch(CommandContext(
                msg=msg, session=None, key=key, raw="/compact", loop=loop,
            ))

        assert "load" in calls and "save" in calls
        assert loop.sessions.get_or_create(key).provider_state is None

        _reset_loop(loop)
        lock_key = "cli:lock-contention"
        lock_session = loop.sessions.get_or_create(lock_key)
        lock_session.add_message("user", "summarize this conversation")
        await _seed_session(loop, lock_session)

        lock_msg = InboundMessage(channel="cli", sender_id="user", chat_id="lock-contention", content="/compact")
        blocker = sqlite3.connect(loop.sessions._store.path)
        blocker.execute("BEGIN IMMEDIATE")
        task = asyncio.create_task(loop.commands.dispatch(CommandContext(
            msg=lock_msg, session=lock_session, key=lock_key, raw="/compact", loop=loop,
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
async def test_compact_lifecycle_aliases_noop_and_shared_checkpoint(tmp_path) -> None:
    async with _make_loop(tmp_path / "lifecycle") as loop:
        bus = loop.bus
        for i, command in enumerate(("/compact", " /COMPACT@nanobot ", "/summarize")):
            _reset_loop(loop)
            chat_id = f"lifecycle-{i}"
            key = f"cli:{chat_id}"
            session = loop.sessions.get_or_create(key)
            session.add_message("user", "important question")
            session.add_message("assistant", "important answer")
            session.provider_state = ProviderConversationState(
                kind="openai_responses",
                provider="openai:test",
                model="test-model",
                version=1,
                payload={"items": []},
            )
            await _seed_session(loop, session)

            msg = InboundMessage(channel="cli", sender_id="user", chat_id=chat_id, content=command)
            response = await loop._process_message(msg, runtime=loop.llm_runtime())

            assert response is None, command
            assert bus.outbound_size == 2
            started = bus.outbound.get_nowait().event
            completed = bus.outbound.get_nowait().event
            assert isinstance(started, ContextCompactionEvent)
            assert isinstance(completed, ContextCompactionEvent)
            assert (started.phase, completed.phase) == ("started", "succeeded")
            assert started.compaction_id == completed.compaction_id
            assert started.reason == completed.reason == "manual"
            assert started.notify is True and completed.notify is True

            loop.sessions.state.forget_transient(key)
            reloaded = loop.sessions.get_or_create(key)
            assert reloaded.provider_state is None
            assert reloaded.messages[:-1] == session.messages
            assert is_hidden_history_message(reloaded.messages[-1])
            assert reloaded.last_archived == 2
            assert reloaded.get_history() == []
            assert reloaded.metadata["_last_summary"]["text"] == "Portable checkpoint."
            assert len(loop.consolidator.store.read_unprocessed_history(0)) == 1

            second = await loop._process_message(msg, runtime=loop.llm_runtime())
            assert message_text(second) == "Nothing to compact."
            assert bus.outbound_size == 0
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()

        for legacy_commands in (False, True):
            _reset_loop(loop)
            chat_id = f"noop-{legacy_commands}"
            key = f"websocket:{chat_id}"
            session = loop.sessions.get_or_create(key)
            session.add_message("user", "already archived")
            session.add_message("assistant", "old answer")
            session.last_archived = 2
            if legacy_commands:
                session.add_message("user", "/compact", _command=True)
                session.add_message("assistant", "Nothing to compact.", _command=True)
            session.updated_at = datetime.now() - timedelta(minutes=30)
            await _seed_session(loop, session)
            completions = []
            unsub = loop.bus.subscribe(completions.append, TurnCompleted)
            try:
                await run_session(loop, InboundMessage(
                    channel="websocket", sender_id="user", chat_id=chat_id, content="/compact",
                    metadata={"webui_turn_id": "compact-turn"},
                ))
            finally:
                unsub()

            assert loop.bus.outbound_size == 1
            receipt = loop.bus.outbound.get_nowait()
            assert isinstance(receipt.event, CommandResultEvent)
            assert receipt.event.command == "/compact" and message_text(receipt) == "Nothing to compact."
            assert len(completions) == 1
            assert completions[0].context.metadata["webui_turn_id"] == "compact-turn"
            loop.sessions.state.forget_transient(key)
            reloaded = loop.sessions.get_or_create(key)
            assert reloaded.messages == session.messages
            assert reloaded.last_archived == 2
            assert loop.consolidator.store.read_unprocessed_history(0) == []

            loop.settings_store.update(session_ttl_minutes=1)
            assert loop.auto_compact._is_expired(reloaded.updated_at)
            schedule = MagicMock()
            await loop.auto_compact.check_expired(schedule, loop.runtime_for_session)
            schedule.assert_not_called()
            await loop.sessions.state.delete(key)

        _reset_loop(loop)
        shared_chat = "shared-checkpoint"
        shared_key = f"cli:{shared_chat}"
        session = loop.sessions.get_or_create(shared_key)
        session.add_message("user", "large tool turn")
        for i in range(20):
            session.add_message("assistant", "", tool_calls=[{
                "id": f"tool-{i}", "type": "function",
                "function": {"name": "exec", "arguments": "{}"},
            }])
            session.add_message("tool", "x" * 10_000, tool_call_id=f"tool-{i}")
        session.add_message("assistant", "done")
        await _seed_session(loop, session)
        runtime = loop.llm_runtime()
        await loop.consolidator.compact_idle_session(shared_key, runtime=runtime)
        assert loop.sessions.get_or_create(shared_key).get_history() == []

        await loop._process_message(
            InboundMessage(channel="cli", sender_id="user", chat_id=shared_chat, content="/compact"),
            runtime=runtime,
        )
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()
        assert loop.bus.outbound_size == 0
        loop.sessions.state.forget_transient(shared_key)
        reloaded = loop.sessions.get_or_create(shared_key)
        assert len(reloaded.messages) == 43
        assert is_hidden_history_message(reloaded.messages[-1])
        assert reloaded.get_history() == []
        assert reloaded.metadata["_last_summary"]["text"] == "Portable checkpoint."

        reloaded = await loop.sessions.state.get(shared_key)
        reloaded.add_message("user", "next question")
        reloaded.add_message("assistant", "next answer")
        await loop.sessions.state.finish_turn(reloaded)
        await loop.consolidator.compact_idle_session(shared_key, runtime=runtime)
        loop.sessions.state.forget_transient(shared_key)
        assert loop.sessions.get_or_create(shared_key).get_history() == []


async def test_same_archive_cut_and_replay_after_restart(tmp_path):
    calls = [ToolCallRequest(i, "list_dir", {}).to_openai_tool_call() for i in ("a", "b")]
    cases = [
        (trigger, adjacent, f"cli:prefix-{trigger}-{int(adjacent)}")
        for trigger in ("pressure", "manual", "idle", "sdk", "sdk_idle")
        for adjacent in (False, True)
    ]
    async with _make_loop(tmp_path) as loop:
        for trigger, adjacent, key in cases:
            _reset_loop(loop)
            session = loop.sessions.get_or_create(key)
            session.add_message("user", "already archived")
            session.commit_summary_checkpoint("first checkpoint")
            session.add_message("user", "inspect")
            session.add_message("user", "/status", _command=True)
            if adjacent:
                session.add_message("user", "second input")
            session.add_message("assistant", "", tool_calls=calls)
            for i in ("a", "b"):
                session.add_message("tool", f"listing {i}", name="list_dir", tool_call_id=i)
            if trigger == "idle":
                session.updated_at = datetime.now() - timedelta(minutes=20)
            await _seed_session(loop, session)

            def estimate(messages, _tools, _model):
                too_long = "listing b" in str(messages) or "second input" in str(messages)
                return (130_000 if "first checkpoint" in str(messages[0]) and too_long else 100), "test"

            loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
            if trigger == "idle":
                loop.settings_store.update(session_ttl_minutes=15)
                jobs = []
                await loop.auto_compact.check_expired(jobs.append, loop.runtime_for_session)
                assert len(jobs) == 1, (trigger, adjacent)
                await jobs[0]
            elif trigger == "sdk":
                await RuntimeClient(loop).compact_session(key)
            elif trigger == "sdk_idle":
                await RuntimeClient(loop).compact_idle_session(key)
            else:
                await loop.process_direct("/compact" if trigger == "manual" else "continue", session_key=key)
            requests = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list
            assert len(requests) == (2 if trigger == "pressure" else 1), (trigger, adjacent)
            assert requests[0].kwargs["provider_context"].session_id == key
            archive = requests[0].kwargs["messages"]
            assert "first checkpoint" in archive[0]["content"]
            assert [m["content"] for m in archive[1:-1]] == ["inspect"]
            assert len(loop.context.memory.read_unprocessed_history(0)) == 1

    async with _make_loop(tmp_path) as loop:
        for trigger, adjacent, key in cases:
            _reset_loop(loop)
            assert (await loop.sessions.state.get(key)).last_archived == 4, (trigger, adjacent)
            await loop.process_direct("follow up", session_key=key)
            replay = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
            assert "Portable checkpoint." in replay[0]["content"]
            assert replay[1] == {"role": "user", "content": "second input" if adjacent else SYNTHETIC_USER_CONTENT}
            assert replay[2]["tool_calls"] == calls
            assert [(m["tool_call_id"], m["content"]) for m in replay[3:5]] == [("a", "listing a"), ("b", "listing b")]


async def test_compact_across_multiple_windows(tmp_path):
    parts = [f"part {i}" for i in range(12)]
    cases = [("/compact", "cli:rolling-compact"), ("continue", "cli:rolling-continue")]
    async with _make_loop(tmp_path, context_window_tokens=32_768) as loop:
        for command, key in cases:
            _reset_loop(loop)
            loop.runtime_resolver.runtime.provider.generation = GenerationSettings(max_tokens=8192)
            session = loop.sessions.get_or_create(key)
            session.add_message("user", "older context")
            session.commit_summary_checkpoint("original checkpoint")
            for i, part in enumerate(parts):
                session.add_message("assistant" if i % 2 else "user", part)
            await _seed_session(loop, session)

            def estimate(messages, *_):
                overhead = 2313 if "original checkpoint" in messages[0]["content"] else 1000
                return overhead + 11_000 * sum(m["content"] in parts for m in messages), "test"

            loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
            chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
            if command == "/compact":
                chat.side_effect = [LLMResponse(content="partial"), LLMResponse(content=None, finish_reason="error")]
                await loop.process_direct(command, session_key=key)
                assert chat.await_count == 2
                saved = await loop.sessions.state.get(key)
                assert saved.metadata["_last_summary"]["text"] == "original checkpoint"
                assert saved.last_archived == 1
                assert loop.context.memory.read_unprocessed_history(0) == []
                chat.reset_mock()

            chat.side_effect = [LLMResponse(content=f"checkpoint {i}") for i in range(1, 6)] + [LLMResponse(content="done")]
            await loop.process_direct(command, session_key=key)
            requests = [call.kwargs["messages"] for call in chat.await_args_list]
            assert len(requests) == (5 if command == "/compact" else 6)
            for i, request in enumerate(requests[:5]):
                if i:
                    assert f"checkpoint {i}" in request[0]["content"]
                assert [m["content"] for m in request[1:-1]] == parts[2 * i:2 * i + 2]
            assert [e["content"] for e in loop.context.memory.read_unprocessed_history(0)] == ["checkpoint 5"]

    async with _make_loop(tmp_path) as loop:
        for _command, key in cases:
            _reset_loop(loop)
            await loop.process_direct("follow up", session_key=key)
            replay = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
            assert "checkpoint 5" in replay[0]["content"]
            assert [m["content"] for m in replay[1:3]] == parts[-2:]


async def test_stored_and_live_tool_history_use_the_same_projection(tmp_path):
    from nanobot.agent.context_governance import BACKFILL_CONTENT

    async with _make_loop(tmp_path) as loop:
        calls = [ToolCallRequest(i, "list_dir", {}).to_openai_tool_call() for i in ("long", "missing")]
        body = "entry\n" * 8_000
        for idx, command in enumerate(("/compact", "resume listings")):
            _reset_loop(loop)
            session = loop.sessions.get_or_create(f"cli:import-{idx}")
            session.add_message("user", "inspect files")
            session.add_message("assistant", "", tool_calls=calls)
            session.add_message("tool", body, name="list_dir", tool_call_id="long")
            session.add_message("assistant", "done")
            await _seed_session(loop, session)
            loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = lambda m, *_: (
                130_000 if "inspect files" in str(m) and "resume listings" in str(m[-1]) else 100, "test",
            )
            await loop.process_direct(command, session_key=session.key)
            archive = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list[0].kwargs["messages"]
            results = {m["tool_call_id"]: m["content"] for m in archive if m["role"] == "tool"}
            assert 0 < len(results["long"]) <= loop.settings_store.current.max_tool_result_chars < len(body)
            assert results["missing"] == BACKFILL_CONTENT
            assert (await loop.sessions.state.get(session.key)).messages[2]["content"] == body


@pytest.mark.asyncio
async def test_compact_failure_recovery_and_checkpoint_resume(tmp_path) -> None:
    async with _make_loop(tmp_path / "recovery_resume") as loop:
        for over_budget in (False, True):
            _reset_loop(loop)
            chat_id = f"compact-retry-{over_budget}"
            key = f"cli:{chat_id}"
            session = loop.sessions.get_or_create(key)
            session.add_message("user", "Remember the archive policy.")
            session.add_message("assistant", "Noted.")
            await _seed_session(loop, session)

            def estimate(messages, _tools, _model, _ob=over_budget):
                has_history = any(m.get("content") == "Noted." for m in messages)
                new_question = "My new question" in str(messages[-1].get("content"))
                return (150_000 if _ob and has_history and new_question else 100), "test-counter"

            loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.side_effect = [
                LLMResponse(content=None, finish_reason="error"),
                *([LLMResponse(content="The archive policy was discussed.")] if over_budget else []),
                LLMResponse(content="The answer to the new question."),
            ]
            command = InboundMessage(channel="cli", sender_id="user", chat_id=chat_id, content="/compact")
            await loop._process_message(command, runtime=loop.llm_runtime())
            phases = [loop.bus.outbound.get_nowait().event.phase for _ in range(loop.bus.outbound_size)]
            assert phases == ["started", "failed"]
            assert loop.consolidator.store.read_unprocessed_history(0) == []

            response = await loop.process_direct("My new question", session_key=key)
            assert message_text(response) == "The answer to the new question."
            calls = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list
            assert len(calls) == (3 if over_budget else 2)
            answer_messages = calls[-1].kwargs["messages"]
            assert "My new question" in answer_messages[-1]["content"]
            if over_budget:
                assert "The archive policy was discussed." in answer_messages[0]["content"]
            else:
                assert "Remember the archive policy." in str(answer_messages)

        for trigger, summary in (
            ("manual", "The checkpoint inspection is complete."),
            ("idle", "(nothing)"),
        ):
            _reset_loop(loop)
            chat_id = f"checkpoint-resume-{trigger}"
            key = f"cli:{chat_id}"
            session = loop.sessions.get_or_create(key)
            session.add_message("user", "Inspect the checkpoint")
            session.add_message("assistant", "Inspection complete.")
            if trigger == "idle":
                loop.settings_store.update(session_ttl_minutes=15)
                session.updated_at = datetime.now() - timedelta(minutes=20)
            await _seed_session(loop, session)
            loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.return_value = (100, "test")
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.return_value = LLMResponse(content=summary)

            if trigger == "manual":
                await loop._process_message(
                    InboundMessage(channel="cli", sender_id="user", chat_id=chat_id, content="/compact"),
                    runtime=loop.llm_runtime(),
                )
            else:
                await loop.auto_compact._archive(key, runtime=loop.llm_runtime())

            loop.sessions.state.forget_transient(key)
            reloaded = loop.sessions.get_or_create(key)
            assert reloaded.metadata["_last_summary"]["text"] == summary
            assert reloaded.last_archived == 2
            assert reloaded.get_history() == []
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()
            assert loop.bus.inbound_size == 0

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.reset_mock()
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.return_value = LLMResponse(content="Hello!")
            response = await loop.process_direct("hi", session_key=key)
            assert message_text(response) == "Hello!"
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()
            sent = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.call_args.kwargs["messages"]
            assert [m["role"] for m in sent] == ["system", "user"]
            expected_summary = reloaded.metadata["_last_summary"] if summary != "(nothing)" else None
            assert sent[0]["content"] == loop.context.build_system_prompt(
                channel="cli", session_summary=expected_summary, has_cron=False,
            )
            assert sent[1]["content"].startswith("hi\n\n")
            assert (
                f"Current project (JSON path): {json.dumps(str(loop.workspace.resolve()), ensure_ascii=False)}"
                in sent[1]["content"]
            )

            loop.sessions.state.forget_transient(key)
            resumed = loop.sessions.get_or_create(key)
            assert resumed.get_history(include_runtime_context=False) == [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": "Hello!"},
            ]


@pytest.mark.asyncio
async def test_compact_active_turn_locking_and_fifo_barrier(tmp_path) -> None:
    async with _make_loop(tmp_path / "lock_and_fifo") as loop:
        for i, command in enumerate(("/COMPACT@nanobot", "/summarize")):
            _reset_loop(loop)
            chat_id = f"lock-{i}"
            key = f"websocket:{chat_id}"
            msg = InboundMessage(channel="websocket", sender_id="user", chat_id=chat_id, content=command)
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
                await _seed_session(loop, session)

            await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)
            started, sources, succeeded = [
                loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound_size)
            ]
            assert isinstance(started, ContextCompactionEvent) and started.phase == "started"
            assert isinstance(sources, PromptSourcesEvent) and sources.system_sources is not None
            assert isinstance(succeeded, ContextCompactionEvent) and succeeded.phase == "succeeded"
            assert loop.sessions.get_or_create(key).last_archived == 2
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()

        original_compact = loop.consolidator.compact_idle_session
        for i, command_text in enumerate(("/compact", "/summarize")):
            _reset_loop(loop)
            chat_id = f"fifo-{i}"
            key = f"cli:{chat_id}"
            started = asyncio.Event()
            release = asyncio.Event()
            requests: list[list[dict]] = []
            compacted_history: list[dict] = []

            async def capture_compaction(*args, _c=original_compact, _ch=compacted_history, _lp=loop, _k=key, **kwargs):
                _ch.extend(dict(m) for m in _lp.sessions.get_or_create(_k).messages)
                return await _c(*args, **kwargs)

            loop.consolidator.compact_idle_session = capture_compaction

            async def chat(*, messages, _reqs=requests, _st=started, _rel=release, **kwargs):
                _reqs.append([dict(m) for m in messages])
                if len(_reqs) == 1:
                    _st.set()
                    await _rel.wait()
                return LLMResponse(content="answer", finish_reason="stop")

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
            task = asyncio.create_task(run_session(loop, InboundMessage(
                channel="cli", sender_id="u", chat_id=chat_id, content="initial question",
            )))
            try:
                await asyncio.wait_for(started.wait(), timeout=30)
                await loop._enqueue_session_message(InboundMessage(
                    channel="cli", sender_id="u", chat_id=chat_id, content="before compaction",
                ))
                command = InboundMessage(channel="cli", sender_id="u", chat_id=chat_id, content=command_text)
                await loop._dispatch_command_inline(command, command.content, loop.commands.dispatch)
                await loop._enqueue_session_message(InboundMessage(
                    channel="cli", sender_id="u", chat_id=chat_id, content="after compaction",
                ))
                release.set()
                await asyncio.wait_for(task, timeout=30)
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                loop.consolidator.compact_idle_session = original_compact

            assert [
                public_history_message(m)["content"] for m in compacted_history if m["role"] == "user"
            ] == ["initial question", "before compaction"]
            assert all(command_text != m.get("content") for req in requests for m in req)
            assert "after compaction" in str(requests[-1])
            events = [loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound_size)]
            assert [ev.phase for ev in events if isinstance(ev, ContextCompactionEvent)] == [
                "started", "succeeded",
            ]


@pytest.mark.asyncio
async def test_stop_cancels_waiting_queued_and_inflight_compaction(tmp_path) -> None:
    async with _make_loop(tmp_path / "stop_cases") as loop:
        for i, command in enumerate(("/compact", "/summarize")):
            _reset_loop(loop)
            chat_lock = f"stop-lock-{i}"
            key_lock = f"websocket:{chat_lock}"
            msg = InboundMessage(
                channel="websocket", sender_id="user", chat_id=chat_lock, content=command,
                metadata={"webui_turn_id": "queued-compact"},
            )
            completions = []
            unsub = loop.bus.subscribe(completions.append, TurnCompleted)
            try:
                async with loop._get_session_lock(key_lock):
                    await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)
                    reply = await cmd_stop(CommandContext(msg=msg, session=None, key=key_lock, raw="/stop", loop=loop))
            finally:
                unsub()
            assert message_text(reply) == "Stopped."
            assert len(completions) == 1
            assert completions[0].context.metadata["webui_turn_id"] == "queued-compact"

            _reset_loop(loop)
            chat_queued = f"stop-queued-{i}"
            key_queued = f"websocket:{chat_queued}"
            started = asyncio.Event()

            async def blocking_chat(_st=started, **kwargs):
                _st.set()
                await asyncio.Event().wait()

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = blocking_chat
            completions = []
            unsub = loop.bus.subscribe(completions.append, TurnCompleted)
            try:
                await loop._enqueue_session_message(InboundMessage(
                    channel="websocket", sender_id="u", chat_id=chat_queued, content="question",
                ))
                task = next(iter(loop._active_tasks[key_queued]))
                await asyncio.wait_for(started.wait(), timeout=5)
                cmd_msg = InboundMessage(
                    channel="websocket", sender_id="u", chat_id=chat_queued, content=command,
                    metadata={"webui_turn_id": "queued-compact"},
                )
                await loop._dispatch_command_inline(cmd_msg, cmd_msg.content, loop.commands.dispatch)
                await cmd_stop(CommandContext(msg=cmd_msg, session=None, key=key_queued, raw="/stop", loop=loop))
            finally:
                unsub()
            assert task.cancelled()
            assert sum(ev.context.metadata.get("webui_turn_id") == "queued-compact" for ev in completions) == 1
            assert key_queued not in loop._pending_queues

            _reset_loop(loop)
            chat_inflight = f"stop-inflight-{i}"
            key_inflight = f"websocket:{chat_inflight}"
            session = loop.sessions.get_or_create(key_inflight)
            session.add_message("user", "important question")
            session.add_message("assistant", "important answer")
            await _seed_session(loop, session)
            entered = asyncio.Event()

            async def wait_for_cancel(_ent=entered, **_kwargs):
                _ent.set()
                await asyncio.Event().wait()

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.side_effect = wait_for_cancel
            completions = []
            unsub = loop.bus.subscribe(completions.append, TurnCompleted)
            try:
                msg_inflight = InboundMessage(
                    channel="websocket", sender_id="user", chat_id=chat_inflight, content=command,
                    metadata={"webui_turn_id": "compact-turn"},
                )
                await loop._enqueue_session_message(msg_inflight)
                task = next(iter(loop._active_tasks[key_inflight]))
                await asyncio.wait_for(entered.wait(), timeout=5)
                reply = await cmd_stop(CommandContext(
                    msg=msg_inflight, session=session, key=key_inflight, raw="/stop", loop=loop,
                ))
            finally:
                unsub()
            assert message_text(reply) == "Stopped."
            assert task.cancelled()
            assert len(completions) == 1
            assert completions[0].context.metadata["webui_turn_id"] == "compact-turn"
            events = [loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound_size)]
            assert all(isinstance(ev, ContextCompactionEvent) for ev in events)
            assert [ev.phase for ev in events] == ["started", "cancelled"]
            assert [ev.reason for ev in events] == ["manual", "manual"]
            assert events[0].compaction_id == events[1].compaction_id
            loop.sessions.state.forget_transient(key_inflight)
            reloaded = loop.sessions.get_or_create(key_inflight)
            assert reloaded.messages == session.messages
            assert reloaded.last_archived == 0
            assert reloaded.get_history() == session.get_history()
