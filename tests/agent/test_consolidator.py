import asyncio
from dataclasses import replace
from datetime import datetime, timedelta
from threading import Event
from unittest.mock import AsyncMock, MagicMock

import pytest
import tiktoken

from nanobot.agent.context_governance import MeasuredArchivePrefix
from nanobot.agent.memory import (
    _ARCHIVE_TOOL_RESULT,
    _HISTORY_ENTRY_HARD_CAP,
    ArchiveError,
    Consolidator,
    MemoryStore,
)
from nanobot.events import AgentEvent, ContextCompactionEvent, EventSink
from nanobot.providers.base import (
    GenerationSettings,
    LLMResponse,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.session.manager import Session
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.prompt_templates import render_template

_ARCHIVE_PROMPT = render_template("agent/consolidator_archive.md", strip=True)


@pytest.fixture
def store(tmp_path):
    return MemoryStore(tmp_path)


@pytest.fixture
def mock_provider():
    p = MagicMock(aclose=AsyncMock())
    p.chat_stream_with_retry = AsyncMock()
    p.generation = GenerationSettings(max_tokens=100)
    return p


@pytest.fixture
def runtime(mock_provider):
    return LLMRuntime.capture(
        mock_provider,
        "test-model",
        context_window_tokens=4096,
    )


def _make_consolidator(workspace):
    store = MemoryStore(workspace)
    sessions = MagicMock()
    sessions.save = MagicMock()
    _session_cache: dict[str, MagicMock] = {}
    sessions.get_or_create = MagicMock(side_effect=lambda key: _session_cache.get(key, MagicMock()))
    sessions._session_cache = _session_cache
    consolidator = Consolidator(
        store=store,
        sessions=sessions,
        build_messages=MagicMock(return_value=[]),
        get_tool_definitions=MagicMock(return_value=[]),
    )
    return consolidator, store


@pytest.fixture
def consolidator(store):
    sessions = MagicMock()
    sessions.save = MagicMock()
    _session_cache: dict[str, MagicMock] = {}
    sessions.get_or_create = MagicMock(side_effect=lambda key: _session_cache.get(key, MagicMock()))
    sessions._session_cache = _session_cache
    return Consolidator(
        store=store,
        sessions=sessions,
        build_messages=MagicMock(return_value=[]),
        get_tool_definitions=MagicMock(return_value=[]),
    )


def _make_real_consolidator(workspace):
    from nanobot.session.manager import SessionManager

    workspace.mkdir(parents=True, exist_ok=True)
    store = MemoryStore(workspace)
    sessions = SessionManager(store.workspace)
    consolidator = Consolidator(
        store=store,
        sessions=sessions,
        build_messages=MagicMock(side_effect=_build_test_messages),
        get_tool_definitions=MagicMock(return_value=[]),
    )
    return consolidator, store


def _tool_round(call_id: str) -> list[dict]:
    return [
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": call_id, "type": "function", "function": {"name": "x", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": call_id, "name": "x", "content": "ok"},
    ]


def _provider_state() -> ProviderConversationState:
    return ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="test-model",
        version=1,
        payload={"items": []},
    )


def _build_test_messages(**kwargs):
    system = "system prompt"
    session_summary = kwargs.get("session_summary")
    if session_summary:
        system += f"\n\n[Archived Context Summary]\n{session_summary['text']}"
    messages = [
        {"role": "system", "content": system},
        *kwargs["history"],
    ]
    if kwargs["current_message"] is not None:
        messages.append({"role": "user", "content": kwargs["current_message"]})
    return messages


async def _archive(
    consolidator,
    messages,
    runtime,
    *,
    session_key="test:session",
):
    return await consolidator.archiver.archive(
        messages,
        runtime=runtime,
        session_key=session_key,
        history=[
            {"role": "system", "content": "system prompt"},
            *messages,
        ],
        request_tools=[],
    )


class TestTurnTranscriptSummary:
    async def test_summarize_transcript_prefix_and_nonpersistent_retry(
        self, tmp_path, mock_provider, runtime,
    ):
        accepted = [
            {"role": "system", "content": "stable system"},
            {"role": "user", "content": "accepted history"},
        ]
        tools = [{"type": "function", "function": {"name": "inspect"}}]

        # 1. Exact accepted prefix and tools forwarded for both normal and "(nothing)" checkpoints
        for index, summary in enumerate(("replacement checkpoint", "(nothing)")):
            case_dir = tmp_path / f"prefix_{index}"
            case_dir.mkdir()
            consolidator, _ = _make_consolidator(case_dir)
            mock_provider.chat_stream_with_retry.reset_mock()
            mock_provider.chat_stream_with_retry.side_effect = None
            mock_provider.chat_stream_with_retry.return_value = LLMResponse(content=summary)

            result = await consolidator.summarize_transcript(
                accepted,
                "previous checkpoint",
                runtime=runtime,
                session_key="test:turn",
                tools=tools,
            )

            assert result == summary, summary
            call = mock_provider.chat_stream_with_retry.await_args.kwargs
            assert call["messages"] == [*accepted, {"role": "user", "content": _ARCHIVE_PROMPT}]
            assert call["tools"] == tools

        # 2. Nonpersistent summary retries after failure without journaling
        retry_dir = tmp_path / "nonpersistent"
        retry_dir.mkdir()
        consolidator, store = _make_consolidator(retry_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            ConnectionError("provider unavailable"),
            LLMResponse(content="Ephemeral checkpoint."),
        ]

        async def summarize():
            return await consolidator.summarize_transcript(
                accepted, None, runtime=runtime, session_key="test:ephemeral-turn",
                tools=[], persist=False,
            )

        with pytest.raises(ArchiveError):
            await summarize()
        assert store.read_unprocessed_history(since_cursor=0) == []

        assert await summarize() == "Ephemeral checkpoint."
        assert store.read_unprocessed_history(since_cursor=0) == []

    async def test_native_compaction_prompt_and_tool_call_recovery(
        self, consolidator, mock_provider, runtime,
    ):
        accepted = [
            {"role": "system", "content": "stable system"},
            {"role": "user", "content": "raw history must not be replayed"},
        ]
        mock_provider.can_resume_conversation_state.return_value = True

        # 1. Native compaction appends only the archive prompt without replaying raw history
        state = _provider_state()
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="replacement checkpoint",
        )
        result = await consolidator.summarize_provider_compaction(
            state,
            accepted,
            "previous checkpoint",
            runtime=runtime,
            session_key="test:turn",
            tools=[{"type": "function", "function": {"name": "inspect"}}],
        )
        assert result == "replacement checkpoint"
        call = mock_provider.chat_stream_with_retry.await_args.kwargs
        assert call["messages"][0] == accepted[0]
        assert call["messages"][-1]["content"] == _ARCHIVE_PROMPT
        assert accepted[1] not in call["messages"]
        assert call["tools"] == []
        provider_context = call["provider_context"]
        assert provider_context.conversation_state is not None
        assert provider_context.conversation_state.payload == state.payload
        assert provider_context.conversation_state.pending_messages == [call["messages"][-1]]

        # 2. Native compaction recovers unexpected tool calls from response state
        mock_provider.chat_stream_with_retry.reset_mock()
        incoming_state = _provider_state()
        response_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="test-model",
            version=1,
            payload={"items": [{"type": "function_call", "call_id": "call-1"}]},
        )
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call-1", name="inspect", arguments={})],
                finish_reason="tool_calls",
                provider_state=response_state,
            ),
            LLMResponse(content="replacement checkpoint", finish_reason="stop"),
        ]
        recovered = await consolidator.summarize_provider_compaction(
            incoming_state,
            accepted,
            "previous checkpoint",
            runtime=runtime,
            session_key="test:turn",
            tools=[{"type": "function", "function": {"name": "inspect"}}],
        )
        assert recovered == "replacement checkpoint"
        first_call, recovery_call = mock_provider.chat_stream_with_retry.await_args_list
        assert first_call.kwargs["tools"] == recovery_call.kwargs["tools"] == []
        recovery_context = recovery_call.kwargs["provider_context"]
        assert recovery_context.conversation_state is not None
        assert recovery_context.conversation_state.payload == response_state.payload
        assert recovery_context.conversation_state.pending_messages == [{
            "role": "tool",
            "tool_call_id": "call-1",
            "name": "inspect",
            "content": _ARCHIVE_TOOL_RESULT,
        }]


class TestConsolidatorSummarize:
    async def test_archive_prompt_contract_generation_session_key_and_persistence(
        self, tmp_path, mock_provider, runtime,
    ):
        # 1. Archive prompt contract requires a cumulative replacement checkpoint
        prompt = _ARCHIVE_PROMPT
        for section in ("## Merge rules", "## What to retain", "## Output"):
            assert section in prompt
        assert "replacement checkpoint" in prompt
        assert "[Archived Context Summary]" in prompt
        assert "current conversation state" in prompt
        assert "SNIP" in prompt
        for mark in ("[permanent]", "[durable]", "[ephemeral]", "[correction]"):
            assert mark in prompt
        assert "working-state handoff" in prompt
        assert "- [mark] fact" in prompt
        assert "[skip]" not in prompt
        assert "(nothing)" in prompt
        assert "history.jsonl" not in prompt

        # 2. Empty messages skip archiving
        empty_dir = tmp_path / "empty"
        empty_dir.mkdir()
        consolidator, _ = _make_consolidator(empty_dir)
        assert await _archive(consolidator, [], runtime) is None

        # 3. Captured generation settings override provider defaults
        gen_dir = tmp_path / "generation"
        gen_dir.mkdir()
        consolidator, _ = _make_consolidator(gen_dir)
        admitted = replace(
            runtime,
            generation=GenerationSettings(
                temperature=0.25,
                max_tokens=321,
                reasoning_effort="medium",
            ),
        )
        mock_provider.generation = GenerationSettings(
            temperature=0.9,
            max_tokens=999,
            reasoning_effort="high",
        )
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Summary.", finish_reason="stop",
        )
        await _archive(consolidator, [{"role": "user", "content": "hello"}], admitted)
        call = mock_provider.chat_stream_with_retry.call_args.kwargs
        assert call["model"] == admitted.model
        assert call["temperature"] == 0.25
        assert call["max_tokens"] == 321
        assert call["reasoning_effort"] == "medium"

        # 4. Session key is appended to history
        key_dir = tmp_path / "session_key"
        key_dir.mkdir()
        consolidator, store = _make_consolidator(key_dir)
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="User fixed a bug in the auth module.", finish_reason="stop",
        )
        await _archive(
            consolidator,
            [{"role": "user", "content": "fix the auth bug"}],
            runtime,
            session_key="telegram:chat-1",
        )
        assert store.read_unprocessed_history(since_cursor=0)[0]["session_key"] == "telegram:chat-1"

        # 5. Archive sanitizes private reasoning tags before persisting
        sanitize_dir = tmp_path / "sanitize"
        sanitize_dir.mkdir()
        consolidator, store = _make_consolidator(sanitize_dir)
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="<think>PRIVATE_REASONING</think>safe summary",
            finish_reason="stop",
            has_tool_calls=False,
        )
        sanitized = await _archive(consolidator, [{"role": "user", "content": "hi"}], runtime)
        persisted = store.read_unprocessed_history(since_cursor=0)[0]["content"]
        assert sanitized is not None
        assert sanitized == persisted == "safe summary"

        # 6. Pathological oversized summary uses history emergency cap (#3412)
        cap_dir = tmp_path / "cap"
        cap_dir.mkdir()
        consolidator, store = _make_consolidator(cap_dir)
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="S" * (_HISTORY_ENTRY_HARD_CAP * 2),
            finish_reason="stop",
        )
        capped = await _archive(consolidator, [{"role": "user", "content": "hi"}], runtime)
        entry = store.read_unprocessed_history(since_cursor=0)[0]
        assert len(entry["content"]) <= _HISTORY_ENTRY_HARD_CAP + 50
        assert capped is not None
        assert capped == entry["content"]

    async def test_estimate_prompt_tokens_tail_and_archived_exclusion(self, consolidator, runtime):
        # 1. Uses full unarchived tail
        full_session = Session(key="test:full-tail")
        for i in range(160):
            full_session.add_message("user", f"msg-{i}")
        captured: dict[str, list[dict]] = {}

        def build_messages(**kwargs):
            captured["history"] = kwargs["history"]
            return kwargs["history"]

        consolidator._build_messages = build_messages
        consolidator.estimate_session_prompt_tokens(full_session, runtime=runtime)
        assert len(captured["history"]) == 160
        assert captured["history"][0]["content"].endswith("msg-0")

        # 2. Excludes already archived replay
        archived_session = Session(key="test:archived-replay")
        for i in range(10):
            archived_session.add_message("user", f"msg-{i}")
        archived_session.last_archived = len(archived_session.messages)
        consolidator.estimate_session_prompt_tokens(archived_session, runtime=runtime)
        assert captured["history"] == []


class TestConsolidatorArchiveErrorHandling:
    async def test_invalid_overviews_and_failures_do_not_journal(
        self, tmp_path, mock_provider, runtime, monkeypatch,
    ):
        # 1. Invalid overviews raise ArchiveError without journaling
        invalid_cases = [
            ("error", "quota exceeded", None),
            ("error", "input too large", "context_window_exceeded"),
            ("length", "partial summary", None),
            ("stop", "", None),
            ("stop", "<think>private reasoning only</think>", None),
        ]
        sample_messages = [
            {"role": "user", "content": "fix the auth bug"},
            {"role": "assistant", "content": "Done, fixed the race condition."},
        ]
        for index, (finish_reason, content, error_kind) in enumerate(invalid_cases):
            case_dir = tmp_path / f"invalid_{index}"
            case_dir.mkdir()
            consolidator, store = _make_consolidator(case_dir)
            mock_provider.chat_stream_with_retry.reset_mock()
            mock_provider.chat_stream_with_retry.return_value = LLMResponse(
                content=content, finish_reason=finish_reason, error_kind=error_kind,
            )
            with pytest.raises(ArchiveError):
                await _archive(consolidator, sample_messages, runtime)
            mock_provider.chat_stream_with_retry.assert_awaited_once()
            assert store.read_unprocessed_history(since_cursor=0) == [], (finish_reason, content)

        # 2. Valid overview preserves summary on success
        ok_dir = tmp_path / "success"
        ok_dir.mkdir()
        consolidator, store = _make_consolidator(ok_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="User fixed a bug in the auth module.", finish_reason="stop",
        )
        result = await _archive(
            consolidator,
            [
                {"role": "user", "content": "fix the auth bug"},
                {"role": "assistant", "content": "Done."},
            ],
            runtime,
        )
        assert result == "User fixed a bug in the auth module."
        entries = store.read_unprocessed_history(since_cursor=0)
        assert len(entries) == 1
        assert entries[0]["content"] == result

        # 3. History write failure propagates without leaving partial history
        disk_dir = tmp_path / "disk_full"
        disk_dir.mkdir()
        consolidator, _ = _make_consolidator(disk_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Summary.", finish_reason="stop",
        )
        consolidator.store.append_history = MagicMock(side_effect=OSError("disk full"))
        with pytest.raises(OSError, match="disk full"):
            await _archive(consolidator, [{"role": "user", "content": "important"}], runtime)
        assert consolidator.store.read_unprocessed_history(0) == []

        # 4. Template failure propagates without invoking provider or journaling
        tpl_dir = tmp_path / "template_fail"
        tpl_dir.mkdir()
        consolidator, _ = _make_consolidator(tpl_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        large_runtime = replace(runtime, context_window_tokens=128_000)
        session = Session(key="test:template")
        session.add_message("user", "important")
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.agent.memory.render_template",
                MagicMock(side_effect=RuntimeError("template failed")),
            )
            with pytest.raises(RuntimeError, match="template failed"):
                await consolidator.archive_session(
                    session, archive_end=len(session.messages), runtime=large_runtime,
                )
        mock_provider.chat_stream_with_retry.assert_not_awaited()
        assert consolidator.store.read_unprocessed_history(0) == []

    async def test_cold_tokenizer_admits_archive_that_fits_in_tokens_not_bytes(
        self, consolidator, mock_provider, runtime, monkeypatch,
    ):
        loop = asyncio.get_running_loop()
        encoding = tiktoken.get_encoding("cl100k_base")

        def load():
            # A cold archive must wait for the loader without blocking its event loop.
            release = Event()
            loop.call_soon_threadsafe(release.set)
            assert release.wait(5), "archive token counting blocked the event loop"
            return encoding

        monkeypatch.setattr("nanobot.utils.token_encoding._encoding", None)
        monkeypatch.setattr("nanobot.utils.token_encoding._build_encoding", load)
        mock_provider.estimate_prompt_tokens = None
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Checkpoint.")
        messages = [{"role": "user", "content": " hello" * 2_000}]
        result = await consolidator.archiver.archive(
            messages, runtime=runtime, session_key="test:cold-archive", history=messages,
            request_tools=[], input_token_budget=4_096, persist=False,
        )
        assert result == "Checkpoint."
        assert mock_provider.chat_stream_with_retry.await_args.kwargs["messages"][0] == messages[0]

    async def test_archive_counts_only_the_delta_of_a_matching_request(
        self, consolidator, mock_provider, runtime,
    ):
        history = [{"role": "user", "content": "old question"}, {"role": "assistant", "content": "done"}]
        tools = [{"type": "function", "function": {"name": "inspect"}}]
        prefix = MeasuredArchivePrefix(mock_provider, runtime.model, history[:1], tools, 120)
        mock_provider.estimate_prompt_tokens.return_value = (10, "provider")
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Checkpoint.")

        async def archive():
            return await consolidator.archiver.archive(
                history, runtime=runtime, session_key="test:archive", history=history, request_tools=tools,
                input_token_budget=125, measured_prefix=prefix, persist=False,
            )

        with pytest.raises(ArchiveError, match="130/125 via reported input plus archive delta"):
            await archive()
        delta, counted_tools, _ = mock_provider.estimate_prompt_tokens.call_args.args
        assert delta[:-1] == history[1:] and delta[-1]["role"] == "user" and counted_tools is None
        mock_provider.chat_stream_with_retry.assert_not_awaited()

        history[0] = {"role": "user", "content": "changed question"}
        assert await archive() == "Checkpoint."
        full, counted_tools, _ = mock_provider.estimate_prompt_tokens.call_args.args
        assert full[:-1] == history and counted_tools == tools


class TestCompactIdleSession:

    @pytest.fixture
    def runtime(self, mock_provider):
        """Exercise the structured idle-consolidation path by default."""
        return LLMRuntime.capture(
            mock_provider,
            "test-model",
            context_window_tokens=128_000,
        )

    @pytest.mark.asyncio
    async def test_idle_compaction_lifecycle_and_noop_guards(
        self, tmp_path, mock_provider, runtime,
    ):
        # 1. Archives full tail, preserves messages, replays checkpoint, and writes session_key
        rc, store = _make_real_consolidator(tmp_path / "full_tail")
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Summary of old conversation.", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:test")
        session.provider_state = _provider_state()
        old_ts = session.updated_at
        for i in range(20):
            session.add_message("user", f"user msg {i}")
            session.add_message("assistant", f"assistant msg {i}")
        session.updated_at = old_ts
        rc.sessions.save(session)

        result = await rc.compact_idle_session("cli:test", runtime=runtime)
        assert result == "Summary of old conversation."
        rc.sessions.invalidate("cli:test")
        reloaded = rc.sessions.get_or_create("cli:test")
        assert len(reloaded.messages) == 41
        assert reloaded.messages[0]["content"] == "user msg 0"
        assert reloaded.last_archived == 40
        assert reloaded.provider_state is None
        assert reloaded.get_history(max_messages=40) == []
        meta = reloaded.metadata.get("_last_summary")
        assert meta is not None
        assert meta["text"] == "Summary of old conversation."
        assert "last_active" in meta
        assert reloaded.updated_at == old_ts
        assert store.read_unprocessed_history(since_cursor=0)[0]["session_key"] == "cli:test"

        # 2. Short idle session archives once and second call is noop
        rc, store = _make_real_consolidator(tmp_path / "short")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Short summary.", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:short")
        session.add_message("user", "hello")
        session.add_message("assistant", "hi")
        rc.sessions.save(session)

        first = await rc.compact_idle_session("cli:short", runtime=runtime)
        second = await rc.compact_idle_session("cli:short", runtime=runtime)
        assert first == "Short summary."
        assert second == ""
        mock_provider.chat_stream_with_retry.assert_awaited_once()
        assert len(store.read_unprocessed_history(since_cursor=0)) == 1
        reloaded = rc.sessions.get_or_create("cli:short")
        assert reloaded.last_archived == 2
        assert reloaded.get_history() == []

        # 3. Already-archived session with no new messages is noop and preserves provider_state
        rc, store = _make_real_consolidator(tmp_path / "archived_noop")
        mock_provider.chat_stream_with_retry.reset_mock()
        session = rc.sessions.get_or_create("cli:archived-idle")
        session.provider_state = _provider_state()
        session.add_message("user", "already archived")
        session.add_message("assistant", "old answer")
        session.last_archived = 2
        rc.sessions.save(session)
        rc.sessions.invalidate("cli:archived-idle")

        noop = await rc.compact_idle_session("cli:archived-idle", runtime=runtime)
        assert noop == ""
        mock_provider.chat_stream_with_retry.assert_not_awaited()
        reloaded = rc.sessions.get_or_create("cli:archived-idle")
        assert reloaded.last_archived == 2
        assert "_last_summary" not in reloaded.metadata
        assert reloaded.provider_state == _provider_state()
        assert store.read_unprocessed_history(since_cursor=0) == []

        # 4. Empty session does not refresh timestamp
        rc, _ = _make_real_consolidator(tmp_path / "empty_ts")
        session = rc.sessions.get_or_create("cli:empty")
        empty_ts = datetime.now() - timedelta(hours=2)
        session.updated_at = empty_ts
        rc.sessions.save(session)
        assert await rc.compact_idle_session("cli:empty", runtime=runtime) == ""
        reloaded = rc.sessions.get_or_create("cli:empty")
        assert reloaded.updated_at == empty_ts
        assert reloaded.metadata == {}

        # 5. "(nothing)" commits checkpoint once without journaling
        rc, store = _make_real_consolidator(tmp_path / "nothing")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="(nothing)", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:nothing")
        for i in range(10):
            session.add_message("user", f"u{i}")
            session.add_message("assistant", f"a{i}")
        rc.sessions.save(session)

        first_nothing = await rc.compact_idle_session("cli:nothing", runtime=runtime)
        second_nothing = await rc.compact_idle_session("cli:nothing", runtime=runtime)
        assert first_nothing == "(nothing)"
        assert second_nothing == ""
        reloaded = rc.sessions.get_or_create("cli:nothing")
        assert reloaded.metadata["_last_summary"]["text"] == "(nothing)"
        assert store.read_unprocessed_history(0) == []
        assert reloaded.last_archived == 20
        assert reloaded.get_history() == []
        mock_provider.chat_stream_with_retry.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_idle_chat_replays_full_history_but_budgets_only_a_verified_delta(
        self, tmp_path, mock_provider, runtime,
    ):
        from nanobot.agent.archive_receipt import ARCHIVE_RECEIPT_KEY, make_archive_receipt

        rc, _ = _make_real_consolidator(tmp_path)
        runtime = replace(runtime, snapshot_signature=("endpoint",), context_window_tokens=4096)
        mock_provider.provider_name = "chat"
        session = rc.sessions.get_or_create("cli:chat")
        session.add_message("user", " hello" * 6000)
        prefix = _build_test_messages(history=session.get_text_history(), current_message=None)
        session.metadata[ARCHIVE_RECEIPT_KEY] = make_archive_receipt(runtime, prefix, [], 2400)
        session.add_message("assistant", "answered")
        rc.sessions.save(session)
        mock_provider.estimate_prompt_tokens.side_effect = lambda msgs, tools, model: (
            (6000 if msgs[0]["role"] == "system" else 100), "provider",
        )
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Checkpoint.")

        # A changed system instruction must not inherit the old input measurement.
        session.metadata["_last_summary"] = {"text": "changed", "last_active": session.updated_at.isoformat()}
        with pytest.raises(ArchiveError, match="6000/"):
            await rc.archive_session(session, archive_end=2, runtime=runtime)
        mock_provider.chat_stream_with_retry.assert_not_awaited()
        assert await rc.compact_idle_session(session.key, runtime=runtime) == "Checkpoint."
        req = mock_provider.chat_stream_with_retry.await_args.kwargs
        assert req["provider_context"] is None and req["messages"][:-2] == prefix
        counted = mock_provider.estimate_prompt_tokens.call_args.args[0]
        assert counted == req["messages"][-2:]
        assert counted[0] == {"role": "assistant", "content": "answered"}

    @pytest.mark.asyncio
    async def test_idle_uses_only_a_native_state_covering_the_selected_history(
        self, tmp_path, mock_provider, runtime,
    ):
        from nanobot.providers.openai_responses.converters import convert_messages

        rc, _ = _make_real_consolidator(tmp_path)
        tools = [{"type": "function", "function": {"name": "inspect"}}]
        rc.archiver._get_tool_definitions.return_value = tools
        session = Session(key="cli:native")
        session.add_message("user", "first")
        session.add_message("assistant", "done")
        _, items = convert_messages(session.get_text_history())
        state = _provider_state()
        state.payload.update(items=items, context_tokens=100)
        session.provider_state = state
        mock_provider.can_resume_conversation_state.return_value = True
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Checkpoint.")

        async def request(end):
            await rc.archive_session(session, archive_end=end, runtime=runtime)
            return mock_provider.chat_stream_with_retry.await_args.kwargs

        req = await request(2)
        resumed = req["provider_context"].conversation_state
        assert resumed.payload == state.payload
        assert resumed.pending_messages == [{"role": "user", "content": _ARCHIVE_PROMPT}]
        assert req["provider_context"].requires_conversation_state is False
        # Full portable history and tools stay attached so prompt caches and fallbacks work cleanly.
        assert [m["role"] for m in req["messages"]] == ["system", "user", "assistant", "user"]
        assert req["tools"] == tools
        assert not state.pending_messages
        # An oversized native replay must not bypass the archive input budget.
        state.payload["context_tokens"] = runtime.context_window_tokens
        assert (await request(2))["provider_context"] is None
        state.payload["context_tokens"] = 100

        # Never use the state for a partial archive, a different endpoint, or a stale suffix.
        assert (await request(1))["provider_context"] is None
        mock_provider.can_resume_conversation_state.return_value = False
        assert (await request(2))["provider_context"] is None
        mock_provider.can_resume_conversation_state.return_value = True
        session.add_message("user", "not in the saved state")
        req = await request(3)
        assert req["provider_context"] is None
        assert req["messages"][-2]["content"] == "not in the saved state"

    @pytest.mark.asyncio
    async def test_idle_native_archive_gracefully_falls_back_while_compaction_summary_requires_state(
        self, tmp_path,
    ):
        from unittest.mock import patch

        from openai.types.chat import ChatCompletionChunk

        from nanobot.config.schema import ModelPresetConfig
        from nanobot.providers.fallback_provider import FallbackProvider
        from nanobot.providers.model_api import ModelAPICapabilities
        from nanobot.providers.model_options import ModelOptions
        from nanobot.providers.openai_compat_provider import OpenAICompatProvider
        from nanobot.providers.openai_responses.converters import convert_messages
        from nanobot.providers.openai_responses.state import build_responses_state
        from nanobot.providers.registry import find_by_name

        class _FakeStream:
            def __init__(self, items_iter):
                self._items = items_iter

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_exc):
                return False

            def __aiter__(self):
                async def _gen():
                    for item in self._items:
                        yield item

                return _gen()

            async def close(self):
                pass

        def fake_chat_stream(text: str):
            chunk = ChatCompletionChunk.model_validate({
                "id": "chatcmpl-stream",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "test-model",
                "choices": [{"index": 0, "finish_reason": "stop", "delta": {"content": text}}],
                "usage": None,
            })
            return _FakeStream([chunk])

        def fake_responses_stream(text: str):
            events = [
                {"type": "response.output_text.delta", "delta": text},
                {
                    "type": "response.completed",
                    "response": {
                        "status": "completed",
                        "output": [{
                            "type": "message", "role": "assistant", "status": "completed",
                            "content": [{"type": "output_text", "text": text}],
                        }],
                        "usage": {"input_tokens": 120, "output_tokens": 10, "total_tokens": 130},
                    },
                },
            ]
            return _FakeStream(events)

        rc, _ = _make_real_consolidator(tmp_path)
        openai_spec = find_by_name("openai")
        session = Session(key="cli:compat-routing")
        session.add_message("user", "first")
        session.add_message("assistant", "done")
        _, items = convert_messages(session.get_text_history())

        # 1. Idle archive keeps the full portable transcript alongside provider_state, so
        # chat-only config, open Responses circuits, and route_reasoning changes all fall back cleanly.
        for case in ("chat_only", "circuit_open", "reasoning_off"):
            model = "gpt-4o" if case == "reasoning_off" else "gpt-5-chat"
            mock_chat = AsyncMock(return_value=fake_chat_stream("Portable checkpoint."))
            mock_responses = AsyncMock(side_effect=AssertionError("unexpected Responses call"))
            with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
                mock_client_cls.return_value.chat.completions.create = mock_chat
                mock_client_cls.return_value.responses.create = mock_responses
                provider = OpenAICompatProvider(
                    api_key="sk-test", default_model=model, spec=openai_spec,
                    model_api=(
                        ModelAPICapabilities(("chat_completions",), "chat_completions")
                        if case == "chat_only" else None
                    ),
                )
                if case == "circuit_open":
                    for _ in range(3):
                        provider._record_responses_failure(model, None)
                state = build_responses_state(
                    provider=provider._responses_state_provider(), model=model,
                    input_items=items, output_items=[],
                )
                state.payload["context_tokens"] = 100
                session.provider_state = state
                rt = LLMRuntime.capture(provider, model, context_window_tokens=16384)
                if case == "reasoning_off":
                    rt = rt.with_model_options(ModelOptions(reasoning_effort="none"))
                assert await rc.archive_session(session, archive_end=2, runtime=rt) == "Portable checkpoint."
            mock_responses.assert_not_awaited()
            mock_chat.assert_awaited_once()
            sent_roles = [m["role"] for m in mock_chat.await_args.kwargs["messages"]]
            assert sent_roles == ["system", "user", "assistant", "user"], case

        # 2. When Responses routing IS active, prepare_responses_input replays prior_items directly.
        mock_chat = AsyncMock(side_effect=AssertionError("unexpected Chat call"))
        mock_responses = AsyncMock(return_value=fake_responses_stream("Native checkpoint."))
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
            mock_client_cls.return_value.chat.completions.create = mock_chat
            mock_client_cls.return_value.responses.create = mock_responses
            routed = OpenAICompatProvider(api_key="sk-test", default_model="gpt-4o", spec=openai_spec)
            state = build_responses_state(
                provider=routed._responses_state_provider(), model="gpt-4o",
                input_items=items, output_items=[],
            )
            state.payload["context_tokens"] = 100
            session.provider_state = state
            rt = LLMRuntime.capture(routed, "gpt-4o", context_window_tokens=16384).with_model_options(
                ModelOptions(reasoning_effort="high"),
            )
            assert await rc.archive_session(session, archive_end=2, runtime=rt) == "Native checkpoint."
        mock_chat.assert_not_awaited()
        mock_responses.assert_awaited_once()
        wire_input = mock_responses.await_args.kwargs["input"]
        assert len(wire_input) == len(items) + 1
        assert wire_input[-1]["content"][0]["text"] == _ARCHIVE_PROMPT

        # 3. FallbackProvider: idle archive fails over cleanly with full history, while delta-only
        # summarize_provider_compaction skips incompatible fallbacks.
        primary = MagicMock(aclose=AsyncMock())
        primary.provider_name = "openai"
        primary.get_default_model.return_value = "gpt-5"
        primary.generation = GenerationSettings(max_tokens=100)
        primary.supports_images = True
        primary.can_resume_conversation_state.return_value = True
        primary.supports_native_compaction.return_value = False
        primary._image_input_error.return_value = None
        primary.chat_stream_with_retry = AsyncMock(
            return_value=LLMResponse(content="upstream 503", finish_reason="error", error_status_code=503),
        )
        fallback = MagicMock(aclose=AsyncMock())
        fallback.can_resume_conversation_state.return_value = False
        fallback.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Fallback checkpoint."))
        wrapper = FallbackProvider(
            primary=primary,
            fallback_presets=[ModelPresetConfig(model="claude-sonnet-4-6")],
            provider_factory=lambda _preset: fallback,
        )
        rt = LLMRuntime.capture(wrapper, "gpt-5", context_window_tokens=4096)
        assert await rc.archive_session(session, archive_end=2, runtime=rt) == "Fallback checkpoint."
        fb_req = fallback.chat_stream_with_retry.await_args.kwargs
        assert fb_req["provider_context"].conversation_state is None
        assert [m["role"] for m in fb_req["messages"]] == ["system", "user", "assistant", "user"]

        fallback.chat_stream_with_retry.reset_mock()
        fallback.aclose.reset_mock()
        with pytest.raises(ArchiveError):
            await rc.summarize_provider_compaction(
                state,
                [{"role": "system", "content": "sys"}, {"role": "user", "content": "first"}],
                None,
                runtime=rt,
                session_key=session.key,
                tools=[],
            )
        fallback.chat_stream_with_retry.assert_not_awaited()
        fallback.aclose.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_idle_compaction_events_and_failure_preservation(
        self, tmp_path, mock_provider, runtime,
    ):
        # 1. Manual compaction lifecycle events emitted with notify=True
        rc, _ = _make_real_consolidator(tmp_path / "events")
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Summary.", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:events")
        session.add_message("user", "question")
        session.add_message("assistant", "answer")
        rc.sessions.save(session)
        events: list[ContextCompactionEvent] = []

        async def observe(event: AgentEvent) -> None:
            if isinstance(event, ContextCompactionEvent):
                events.append(event)

        result = await rc.compact_idle_session(
            "cli:events", runtime=runtime, events=EventSink(observe), notify=True,
        )
        assert result == "Summary."
        assert [event.phase for event in events] == ["started", "succeeded"]
        assert events[0].compaction_id == events[1].compaction_id
        assert all(event.notify for event in events)

        # 2. Event callback failure does not abort compaction
        rc, _ = _make_real_consolidator(tmp_path / "event_fail")
        session = rc.sessions.get_or_create("cli:event-callback-failure")
        session.add_message("user", "question")
        rc.sessions.save(session)

        async def fail_observer(_event: AgentEvent) -> None:
            raise RuntimeError("channel unavailable")

        assert await rc.compact_idle_session(
            "cli:event-callback-failure", runtime=runtime, events=EventSink(fail_observer),
        ) == "Summary."
        assert rc.sessions.get_or_create("cli:event-callback-failure").last_archived == 1

        # 3. Archive failure preserves provider_state and replay progress
        rc, _ = _make_real_consolidator(tmp_path / "archive_fail")
        session = rc.sessions.get_or_create("cli:failed-archive")
        session.add_message("user", "Keep this context")
        session.provider_state = _provider_state()
        rc.sessions.save(session)
        rc.archive_session = AsyncMock(side_effect=OSError("disk full"))
        with pytest.raises(OSError, match="disk full"):
            await rc.compact_idle_session(session.key, runtime=runtime)
        rc.sessions.invalidate(session.key)
        reloaded = rc.sessions.get_or_create(session.key)
        assert reloaded.provider_state == _provider_state()
        assert reloaded.last_archived == 0
        assert "_last_summary" not in reloaded.metadata

        # 4. Missing summary (None or "") emits failed phase and preserves replay
        for index, missing_summary in enumerate((None, "")):
            rc, _ = _make_real_consolidator(tmp_path / f"missing_summary_{index}")
            session = rc.sessions.get_or_create("cli:missing-summary")
            session.add_message("user", "Keep this context")
            session.provider_state = _provider_state()
            rc.sessions.save(session)
            rc.archive_session = AsyncMock(return_value=missing_summary)
            observed = []

            async def observe_missing(event, bucket=observed):
                bucket.append(event)

            res = await rc.compact_idle_session(
                session.key, runtime=runtime, events=EventSink(observe_missing),
            )
            assert res is None, repr(missing_summary)
            assert [event.phase for event in observed] == ["started", "failed"]
            rc.sessions.invalidate(session.key)
            reloaded = rc.sessions.get_or_create(session.key)
            assert reloaded.provider_state == _provider_state()
            assert reloaded.last_archived == 0
            assert reloaded.get_history() == [{"role": "user", "content": "Keep this context"}]

    @pytest.mark.asyncio
    async def test_idle_compaction_incremental_history_boundaries_and_images(
        self, tmp_path, mock_provider, runtime, monkeypatch,
    ):
        from nanobot.session.image_attachments import persist_user_image_blocks

        # 1. Archive and token probe use [image] markers without reading attachments
        rc, _ = _make_real_consolidator(tmp_path / "images")
        img_session = Session(key="cli:archive-images")
        img_session.add_message("user", persist_user_image_blocks([
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,YQ=="}},
            {"type": "text", "text": "compare"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,Yg=="}},
        ]))
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Compared two images.")
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.session.image_attachments.read_atomic_bytes",
                lambda *_: pytest.fail("text history opened an image"),
            )
            rc.estimate_session_prompt_tokens(img_session, runtime=runtime)
            img_summary = await rc.archive_session(img_session, archive_end=1, runtime=runtime)
        assert img_summary == "Compared two images."
        assert mock_provider.chat_stream_with_retry.await_args.kwargs["messages"][1]["content"] == [
            {"type": "text", "text": "[image]"},
            {"type": "text", "text": "compare"},
            {"type": "text", "text": "[image]"},
        ]

        # 2. Incremental new messages advance existing archive progress
        rc, _ = _make_real_consolidator(tmp_path / "incremental")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            MagicMock(content="First replacement checkpoint.", finish_reason="stop"),
            MagicMock(content="Second replacement checkpoint.", finish_reason="stop"),
        ]
        session = rc.sessions.get_or_create("cli:incremental")
        session.add_message("user", "first user")
        session.add_message("assistant", "first assistant")
        rc.sessions.save(session)

        first = await rc.compact_idle_session("cli:incremental", runtime=runtime)
        current = await rc.sessions.state.get("cli:incremental")
        current.add_message("user", "second user")
        current.add_message("assistant", "second assistant")
        await rc.sessions.state.finish_turn(current)
        second = await rc.compact_idle_session("cli:incremental", runtime=runtime)
        assert first == "First replacement checkpoint."
        assert second == "Second replacement checkpoint."
        assert mock_provider.chat_stream_with_retry.await_count == 2
        latest_build = rc.archiver._build_messages.call_args_list[-1].kwargs
        assert latest_build["session_summary"]["text"] == "First replacement checkpoint."
        latest_messages = mock_provider.chat_stream_with_retry.await_args_list[-1].kwargs["messages"]
        assert [m["content"] for m in latest_messages[1:-1]] == ["second user", "second assistant"]
        assert latest_messages[-1]["content"] == _ARCHIVE_PROMPT
        rc.sessions.invalidate("cli:incremental")
        reloaded = rc.sessions.get_or_create("cli:incremental")
        assert reloaded.last_archived == 5
        assert reloaded.metadata["_last_summary"]["text"] == second

        # 3. "(nothing)" replaces a previous checkpoint on incremental compaction
        rc, _ = _make_real_consolidator(tmp_path / "nothing_replaces")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(content="Existing checkpoint.", finish_reason="stop"),
            LLMResponse(content="(nothing)", finish_reason="stop"),
        ]
        session = rc.sessions.get_or_create("cli:nothing-after-summary")
        session.add_message("user", "important first turn")
        session.add_message("assistant", "important result")
        rc.sessions.save(session)
        await rc.compact_idle_session("cli:nothing-after-summary", runtime=runtime)
        current = await rc.sessions.state.get("cli:nothing-after-summary")
        current.add_message("user", "thanks")
        current.add_message("assistant", "you're welcome")
        await rc.sessions.state.finish_turn(current)
        nothing_res = await rc.compact_idle_session("cli:nothing-after-summary", runtime=runtime)
        assert nothing_res == "(nothing)"
        rc.sessions.invalidate("cli:nothing-after-summary")
        reloaded = rc.sessions.get_or_create("cli:nothing-after-summary")
        assert reloaded.last_archived == 5
        assert reloaded.metadata["_last_summary"]["text"] == "(nothing)"

        # 4. Summarizes latest user correction in full history (#4264)
        rc, _ = _make_real_consolidator(tmp_path / "correction")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = None
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Summary.", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:correction")
        for i in range(18):
            session.add_message("user", f"user msg {i}")
            session.add_message("assistant", f"assistant msg {i}")
        session.add_message("user", "no, that's wrong, use approach B")
        session.add_message("assistant", "CORRECTED_FINAL_RESULT_alpha")
        rc.sessions.save(session)
        await rc.compact_idle_session("cli:correction", runtime=runtime)
        sent_messages = mock_provider.chat_stream_with_retry.call_args.kwargs["messages"]
        assert any(m.get("content") == "CORRECTED_FINAL_RESULT_alpha" for m in sent_messages)

        # 5. Respects existing last_archived offset
        rc, _ = _make_real_consolidator(tmp_path / "offset")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Tail summary.", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:offset")
        for i in range(30):
            session.add_message("user", f"u{i}")
            session.add_message("assistant", f"a{i}")
        session.last_archived = 50
        rc.sessions.save(session)
        assert await rc.compact_idle_session("cli:offset", runtime=runtime) == "Tail summary."
        reloaded = rc.sessions.get_or_create("cli:offset")
        assert len(reloaded.messages) == 61
        assert reloaded.last_archived == 60
        sent_messages = mock_provider.chat_stream_with_retry.call_args.kwargs["messages"]
        sent_content = [m.get("content") for m in sent_messages]
        assert "u0" not in sent_content
        assert "u26" in sent_content
        assert sent_messages[-1]["content"] == _ARCHIVE_PROMPT

        # 6. Full archive replaces noncontiguous turns and excludes _command messages
        rc, _ = _make_real_consolidator(tmp_path / "noncontiguous")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = MagicMock(
            content="Tail summary.", finish_reason="stop"
        )
        session = rc.sessions.get_or_create("cli:noncontiguous")
        for i in range(15):
            session.add_message("user", f"user-{i:02d}")
        for i in range(10):
            session.add_message("assistant", f"assistant-{i:02d}")
        rc.sessions.save(session)
        assert await rc.compact_idle_session("cli:noncontiguous", runtime=runtime) == "Tail summary."
        reloaded = rc.sessions.get_or_create("cli:noncontiguous")
        assert len(reloaded.messages) == 26
        assert reloaded.last_archived == 25
        assert reloaded.get_history(max_messages=25) == []
        sent_content = [
            m.get("content") for m in mock_provider.chat_stream_with_retry.call_args.kwargs["messages"]
        ]
        assert "user-00" in sent_content
        assert "assistant-09" in sent_content
        assert "user-14" in sent_content

        rc, _ = _make_real_consolidator(tmp_path / "commands")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="Summary.", finish_reason="stop",
        )
        cmd_session = rc.sessions.get_or_create("cli:commands")
        cmd_session.add_message("user", "already archived user")
        cmd_session.add_message("assistant", "already archived answer")
        cmd_session.last_archived = 2
        cmd_session.add_message("user", "/status", _command=True)
        cmd_session.add_message("assistant", "status output", _command=True)
        cmd_session.add_message("user", "new user")
        cmd_session.add_message("assistant", "new answer")
        rc.sessions.save(cmd_session)
        await rc.compact_idle_session("cli:commands", runtime=runtime)
        cmd_sent = mock_provider.chat_stream_with_retry.call_args.kwargs["messages"]
        assert [m.get("content") for m in cmd_sent[1:-1]] == ["new user", "new answer"]
        assert cmd_sent[-1]["content"] == _ARCHIVE_PROMPT

    @pytest.mark.asyncio
    async def test_idle_compaction_tool_history_recovery_and_budget(
        self, tmp_path, mock_provider, runtime,
    ):
        # 1. Preserves tool history in archive request and persists only the overview
        rc, store = _make_real_consolidator(tmp_path / "tool_history")
        tools = [{"type": "function", "function": {"name": "lookup"}}]
        rc.archiver._get_tool_definitions.return_value = tools
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="Overview from the temporary turn.", finish_reason="stop",
        )
        session = rc.sessions.get_or_create("cli:tool-history")
        session.add_message("user", "look this up")
        session.messages.extend(_tool_round("call-1"))
        session.add_message("assistant", "final answer")
        rc.sessions.save(session)

        result = await rc.compact_idle_session("cli:tool-history", runtime=runtime)
        assert result == "Overview from the temporary turn."
        call = mock_provider.chat_stream_with_retry.call_args.kwargs
        sent_messages = call["messages"]
        assert [m["role"] for m in sent_messages] == [
            "system", "user", "assistant", "tool", "assistant", "user",
        ]
        assert sent_messages[2]["tool_calls"][0]["id"] == "call-1"
        assert sent_messages[-1]["content"] == _ARCHIVE_PROMPT
        assert call["tools"] == tools
        assert "tool_choice" not in call
        reloaded = rc.sessions.get_or_create("cli:tool-history")
        assert len(reloaded.messages) == 5
        assert reloaded.messages[-2]["content"] == "final answer"
        assert all(
            "memory overview" not in str(m.get("content", "")).lower() for m in reloaded.messages
        )
        assert [e["content"] for e in store.read_unprocessed_history(since_cursor=0)] == [
            "Overview from the temporary turn."
        ]

        # 2. Unexpected tool call response retries once with disabled tool results
        rc, store = _make_real_consolidator(tmp_path / "unexpected_tool")
        two_tools = [
            {"type": "function", "function": {"name": "lookup"}},
            {"type": "function", "function": {"name": "read_file"}},
        ]
        rc.archiver._get_tool_definitions.return_value = two_tools
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(id="call-1", name="lookup", arguments={}),
                    ToolCallRequest(id="call-2", name="read_file", arguments={}),
                ],
                finish_reason="stop",
                provider_state=_provider_state(),
            ),
            LLMResponse(content="Recovered archive summary.", finish_reason="stop"),
        ]
        session = rc.sessions.get_or_create("cli:unexpected-tool")
        session.add_message("user", "remember this")
        session.add_message("assistant", "important answer")
        rc.sessions.save(session)

        recovered = await rc.compact_idle_session("cli:unexpected-tool", runtime=runtime)
        assert recovered == "Recovered archive summary."
        assert mock_provider.chat_stream_with_retry.await_count == 2
        first_call, recovery_call = mock_provider.chat_stream_with_retry.await_args_list
        assert first_call.kwargs["tools"] == recovery_call.kwargs["tools"] == two_tools
        assert first_call.kwargs["provider_context"] is None
        assert recovery_call.kwargs["provider_context"] is None
        assert "tool_choice" not in first_call.kwargs
        assert "tool_choice" not in recovery_call.kwargs
        recovery_messages = recovery_call.kwargs["messages"]
        assert [m["role"] for m in recovery_messages[-3:]] == ["assistant", "tool", "tool"]
        assert [m["tool_call_id"] for m in recovery_messages[-2:]] == ["call-1", "call-2"]
        assert all("does not execute tools" in m["content"] for m in recovery_messages[-2:])
        assert [e["content"] for e in store.read_unprocessed_history(since_cursor=0)] == [
            "Recovered archive summary."
        ]
        assert rc.sessions.get_or_create("cli:unexpected-tool").last_archived == 2

        # 3. Repeated tool call response raises ArchiveError and preserves replay
        rc, store = _make_real_consolidator(tmp_path / "repeated_tool")
        mock_provider.chat_stream_with_retry.reset_mock()
        tool_response = LLMResponse(
            content=None,
            tool_calls=[ToolCallRequest(id="call-1", name="lookup", arguments={})],
            finish_reason="tool_calls",
        )
        mock_provider.chat_stream_with_retry.side_effect = [tool_response, tool_response]
        session = rc.sessions.get_or_create("cli:repeated-tool")
        session.add_message("user", "remember this")
        session.add_message("assistant", "important answer")
        rc.sessions.save(session)

        with pytest.raises(ArchiveError):
            await rc.compact_idle_session(session.key, runtime=runtime)
        assert mock_provider.chat_stream_with_retry.await_count == 2
        assert store.read_unprocessed_history(since_cursor=0) == []
        rc.sessions.invalidate(session.key)
        reloaded = rc.sessions.get_or_create(session.key)
        assert reloaded.last_archived == 0
        assert reloaded.messages == session.messages

        # 4. Oversized prefix is archived only with a fitting context window budget
        rc, store = _make_real_consolidator(tmp_path / "oversized_budget")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = None
        small_runtime = replace(runtime, context_window_tokens=4096)
        session = rc.sessions.get_or_create("sdk:oversized")
        session.add_message("user", "First decision")
        previous = "Earlier durable checkpoint."
        session.commit_summary_checkpoint(previous)
        store.append_history(previous, session_key=session.key)
        transcript = [
            ("user", "Collect findings."),
            ("assistant", " ".join(f"finding-{i}" for i in range(3000))),
            ("user", "Use the last finding."),
        ]
        for role, content in transcript:
            session.add_message(role, content)
        session.provider_state = _provider_state()
        rc.sessions.save(session)
        chat = mock_provider.chat_stream_with_retry
        chat.return_value = LLMResponse(content="Replacement checkpoint.")

        with pytest.raises(ArchiveError):
            await rc.compact_idle_session(session.key, runtime=small_runtime)
        chat.assert_not_awaited()
        assert [e["content"] for e in store.read_unprocessed_history(0)] == [previous]
        rc.sessions.invalidate(session.key)
        unchanged = rc.sessions.get_or_create(session.key)
        assert unchanged.last_archived == session.last_archived
        assert unchanged.metadata["_last_summary"]["text"] == previous
        assert unchanged.messages == session.messages
        assert unchanged.provider_state == _provider_state()

        budget_res = await rc.compact_idle_session(session.key, runtime=runtime)
        chat.assert_awaited_once()
        request = chat.await_args.kwargs["messages"]
        assert previous in request[0]["content"]
        assert [(m["role"], m["content"]) for m in request[1:-1]] == transcript
        assert budget_res == "Replacement checkpoint."
        assert [e["content"] for e in store.read_unprocessed_history(0)] == [previous, budget_res]
        rc.sessions.invalidate(session.key)
        archived = rc.sessions.get_or_create(session.key)
        assert archived.last_archived == len(session.messages)
        assert archived.messages[:archived.last_archived] == session.messages
        assert archived.metadata["_last_summary"]["text"] == budget_res
        assert archived.get_history() == []

    @pytest.mark.asyncio
    async def test_idle_compaction_concurrency_and_locking(
        self, tmp_path, mock_provider, runtime,
    ):
        # 1. Concurrent turn appended during archive remains unarchived
        rc, _ = _make_real_consolidator(tmp_path / "concurrent")
        session = rc.sessions.get_or_create("cli:concurrent")
        session.provider_state = _provider_state()
        session.add_message("user", "captured user")
        session.add_message("assistant", "captured assistant")
        rc.sessions.save(session)

        async def append_during_archive(**_kwargs):
            current = await rc.sessions.state.get("cli:concurrent")
            current.add_message("user", "late user")
            current.add_message("assistant", "late assistant")
            await rc.sessions.state.finish_turn(current)
            return LLMResponse(content="Summary.", finish_reason="stop")

        mock_provider.chat_stream_with_retry.side_effect = append_during_archive
        await rc.compact_idle_session("cli:concurrent", runtime=runtime)

        rc.sessions.invalidate("cli:concurrent")
        reloaded = rc.sessions.get_or_create("cli:concurrent")
        assert len(reloaded.messages) == 5
        assert reloaded.last_archived == 2
        assert reloaded.provider_state is None
        assert reloaded.get_history()[-1]["content"] == "late assistant"
        assert [m["content"] for m in reloaded.get_history()] == ["late user", "late assistant"]

        # 2. Compaction acquires and releases per-session consolidation lock
        lock_rc, _ = _make_real_consolidator(tmp_path / "lock")
        started = asyncio.Event()
        release_chat = asyncio.Event()

        async def slow_chat(**kwargs):
            started.set()
            await release_chat.wait()
            return LLMResponse(content="Summary.", finish_reason="stop")

        mock_provider.chat_stream_with_retry = slow_chat
        lock_session = lock_rc.sessions.get_or_create("cli:lock")
        for i in range(10):
            lock_session.add_message("user", f"u{i}")
            lock_session.add_message("assistant", f"a{i}")
        lock_rc.sessions.save(lock_session)

        lock = lock_rc.get_lock("cli:lock")
        assert not lock.locked()
        task = asyncio.ensure_future(lock_rc.compact_idle_session("cli:lock", runtime=runtime))
        await started.wait()
        assert lock.locked()
        release_chat.set()
        await task
        assert not lock.locked()

    @pytest.mark.asyncio
    async def test_idle_compaction_agent_loop_resume_and_workspace_prefix(
        self, loop_factory, mock_provider, tmp_path,
    ):
        # 1. Next turn rebuilds context from checkpoint after idle compaction
        mock_provider.can_resume_conversation_state.return_value = True
        mock_provider.estimate_prompt_tokens.return_value = (100, "test")
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="Archived conversation summary.", finish_reason="stop",
        )
        loop = loop_factory(provider=mock_provider)
        try:
            session = loop.sessions.get_or_create("cli:idle-resume")
            for i in range(10):
                session.add_message("user", f"question-{i}")
                session.add_message("assistant", f"answer-{i}")
            session.provider_state = _provider_state()
            loop.sessions.save(session)
            await loop.consolidator.compact_idle_session(
                session.key, runtime=loop.llm_runtime(),
            )
            loop.sessions.invalidate(session.key)
            mock_provider.chat_stream_with_retry.reset_mock()
            mock_provider.chat_stream_with_retry.return_value = LLMResponse(
                content="Next answer.", finish_reason="stop",
            )

            response = await loop.process_direct("Next question", session_key=session.key)
            assert response is not None
            assert response.content == "Next answer."
            sent = mock_provider.chat_stream_with_retry.call_args.kwargs
            assert sent["provider_context"].conversation_state is None
            contents = [message.get("content", "") for message in sent["messages"]]
            assert "Archived conversation summary." in contents[0]
            assert "question-0" not in contents
            assert contents[1:-1] == []
            assert "Next question" in contents[-1]
        finally:
            await loop.aclose()

        # 2. Reuses real prefix for WebUI session workspace scope
        project = tmp_path / "project"
        project.mkdir()
        (tmp_path / "AGENTS.md").write_text("GLOBAL_WORKSPACE_MARKER", encoding="utf-8")
        (project / "AGENTS.md").write_text("PROJECT_WORKSPACE_MARKER", encoding="utf-8")
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="Summary.", finish_reason="stop",
        )
        ws_loop = loop_factory(provider=mock_provider)
        try:
            runtime = ws_loop.llm_runtime()
            ws_session = ws_loop.sessions.get_or_create("websocket:scope")
            ws_session.metadata["workspace_scope"] = {
                "project_path": str(project),
                "access_mode": "restricted",
            }
            ws_session.add_message("user", "project question")
            ws_session.add_message("assistant", "project answer")
            ws_loop.sessions.save(ws_session)
            ordinary_messages = ws_loop.context.build_messages(
                history=ws_session.get_history(max_messages=0),
                current_message="next project question",
                channel="websocket",
                workspace=project,
                has_cron=False,
            )

            await ws_loop.consolidator.compact_idle_session(
                ws_session.key, runtime=runtime,
            )
            sent_messages = runtime.provider.chat_stream_with_retry.call_args.kwargs["messages"]
            assert sent_messages[:-1] == ordinary_messages[:-1]
            assert sent_messages[-1]["content"] == _ARCHIVE_PROMPT
            system = sent_messages[0]["content"]
            assert "PROJECT_WORKSPACE_MARKER" in system
            assert "GLOBAL_WORKSPACE_MARKER" not in system
        finally:
            await ws_loop.aclose()
