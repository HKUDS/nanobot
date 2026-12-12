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
                accepted, runtime=runtime, session_key="test:ephemeral-turn",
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
        # The model sees one merged turn; the session retains all 160 source rows.
        assert len(captured["history"]) == 1
        assert captured["history"][0]["content"].split("\n\n") == [f"msg-{i}" for i in range(160)]
        assert len(full_session.messages) == 160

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

    async def test_archive_length_truncation_recovery_and_salvage(
        self, tmp_path, mock_provider, runtime,
    ):
        from nanobot.providers.base import RetryBudget

        sample_messages = [
            {"role": "user", "content": "analyze malware sample 192.1.6-x64.exe"},
            {"role": "assistant", "content": "Extracted payload at offset 0xdd200."},
        ]
        tools = [{"type": "function", "function": {"name": "inspect"}}]
        high_effort_runtime = replace(
            runtime,
            generation=GenerationSettings(
                temperature=0.1,
                max_tokens=16_000,
                reasoning_effort="max",
            ),
        )

        # 1. Partial visible checkpoint continues once with identical prefix and reasoning_effort (KV cache hit)
        cont_dir = tmp_path / "length_continue"
        cont_dir.mkdir()
        consolidator, store = _make_consolidator(cont_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content="- [ephemeral] Active objective: finish report\n- [durable] Payload offset 0xdd",
                reasoning_content="long reasoning",
                finish_reason="length",
            ),
            LLMResponse(
                content="200\n- [ephemeral] Next action: decode chunk",
                finish_reason="stop",
            ),
        ]
        result = await consolidator.archiver.archive(
            sample_messages,
            runtime=high_effort_runtime,
            session_key="test:length-continue",
            history=[{"role": "system", "content": "sys"}, *sample_messages],
            request_tools=tools,
            retry_budget=RetryBudget(2),
        )
        assert result == (
            "- [ephemeral] Active objective: finish report\n"
            "- [durable] Payload offset 0xdd200\n"
            "- [ephemeral] Next action: decode chunk"
        )
        first_call, second_call = mock_provider.chat_stream_with_retry.await_args_list
        assert first_call.kwargs["reasoning_effort"] == "max"
        assert second_call.kwargs["reasoning_effort"] == "max"
        assert first_call.kwargs["tools"] == second_call.kwargs["tools"] == tools
        assert second_call.kwargs["messages"][:len(first_call.kwargs["messages"])] == first_call.kwargs["messages"]
        assert second_call.kwargs["messages"][-2]["role"] == "assistant"
        assert second_call.kwargs["messages"][-1]["role"] == "user"
        assert store.read_unprocessed_history(since_cursor=0)[0]["content"] == result

        # 2. Repeated length truncation salvages complete lines and drops the cut-off tail line
        salvage_dir = tmp_path / "length_salvage"
        salvage_dir.mkdir()
        consolidator, store = _make_consolidator(salvage_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content="- [ephemeral] Active objective: finish report\n- [durable] SHA256: abc",
                finish_reason="length",
            ),
            LLMResponse(
                content="def\n- [ephemeral] Next action: truncated mid-wo",
                finish_reason="length",
            ),
        ]
        salvaged = await _archive(consolidator, sample_messages, high_effort_runtime)
        assert salvaged == (
            "- [ephemeral] Active objective: finish report\n"
            "- [durable] SHA256: abcdef"
        )
        assert store.read_unprocessed_history(since_cursor=0)[0]["content"] == salvaged

        # 2b. Continuation that restarts with a fresh bullet replaces an orphan/incomplete tail line
        restart_dir = tmp_path / "length_restart_bullet"
        restart_dir.mkdir()
        consolidator, _ = _make_consolidator(restart_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content="- [permanent] Never execute samples locally.\n-",
                finish_reason="length",
            ),
            LLMResponse(
                content="- [permanent] Avoid speculative wording.\n- [durable] cut mid-line",
                finish_reason="length",
            ),
        ]
        restarted = await _archive(consolidator, sample_messages, high_effort_runtime)
        assert restarted == (
            "- [permanent] Never execute samples locally.\n"
            "- [permanent] Avoid speculative wording."
        )

        # 3. Continuation error (e.g. context_window_exceeded) still salvages complete lines from attempt 1
        err_salvage_dir = tmp_path / "length_err_salvage"
        err_salvage_dir.mkdir()
        consolidator, store = _make_consolidator(err_salvage_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content="- [ephemeral] Active objective: finish report\n- [durable] Key file: foo.py\n- [ephemeral] cut",
                finish_reason="length",
            ),
            LLMResponse(
                content="input too large",
                finish_reason="error",
                error_kind="context_window_exceeded",
            ),
        ]
        err_salvaged = await _archive(consolidator, sample_messages, high_effort_runtime)
        assert err_salvaged == (
            "- [ephemeral] Active objective: finish report\n"
            "- [durable] Key file: foo.py"
        )
        assert store.read_unprocessed_history(since_cursor=0)[0]["content"] == err_salvaged

        # 4. Zero retry budget still salvages complete lines without a second call
        zero_budget_dir = tmp_path / "length_zero_budget"
        zero_budget_dir.mkdir()
        consolidator, _ = _make_consolidator(zero_budget_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = None
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="- [ephemeral] Active objective: keep work\n- [ephemeral] cut",
            finish_reason="length",
        )
        budget_salvaged = await consolidator.archiver.archive(
            sample_messages,
            runtime=high_effort_runtime,
            session_key="test:zero-budget",
            history=[{"role": "system", "content": "sys"}, *sample_messages],
            request_tools=[],
            retry_budget=RetryBudget(0),
            persist=False,
        )
        assert budget_salvaged == "- [ephemeral] Active objective: keep work"
        mock_provider.chat_stream_with_retry.assert_awaited_once()

        # 5. Unsalvageable single cut-off fragment still raises ArchiveError without journaling
        unsalvageable_dir = tmp_path / "length_unsalvageable"
        unsalvageable_dir.mkdir()
        consolidator, store = _make_consolidator(unsalvageable_dir)
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = None
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(
            content="partial summary",
            finish_reason="length",
        )
        with pytest.raises(ArchiveError, match="did not complete"):
            await _archive(consolidator, sample_messages, runtime)
        assert mock_provider.chat_stream_with_retry.await_count == 2
        assert store.read_unprocessed_history(since_cursor=0) == []

        # 6. Pure reasoning exhaustion (empty visible content) steps down reasoning_effort to "low"
        for label, raw_content in (
            ("empty_content", ""),
            ("unclosed_think", "<think>exhausted entire budget thinking..."),
        ):
            reason_dir = tmp_path / f"length_reasoning_{label}"
            reason_dir.mkdir()
            consolidator, store = _make_consolidator(reason_dir)
            mock_provider.chat_stream_with_retry.reset_mock()
            mock_provider.chat_stream_with_retry.side_effect = [
                LLMResponse(
                    content=raw_content,
                    reasoning_content="huge reasoning trace",
                    finish_reason="length",
                ),
                LLMResponse(
                    content="- [ephemeral] Active objective: recovered after stepping down",
                    finish_reason="stop",
                ),
            ]
            recovered = await _archive(consolidator, sample_messages, high_effort_runtime)
            assert recovered == "- [ephemeral] Active objective: recovered after stepping down", label
            first_call, second_call = mock_provider.chat_stream_with_retry.await_args_list
            assert first_call.kwargs["reasoning_effort"] == "max"
            assert second_call.kwargs["reasoning_effort"] == "low"
            # History prefix is preserved and no invalid empty assistant turn is appended
            assert second_call.kwargs["messages"][:-1] == first_call.kwargs["messages"][:-1]
            assert second_call.kwargs["messages"][-1]["role"] == "user"
            assert store.read_unprocessed_history(since_cursor=0)[0]["content"] == recovered

        # 7. Native provider_state supports both length continuation and empty-reasoning retry
        mock_provider.can_resume_conversation_state.return_value = True
        native_dir = tmp_path / "length_native_state"
        native_dir.mkdir()
        consolidator, _ = _make_consolidator(native_dir)
        incoming_state = _provider_state()
        partial_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="test-model",
            version=1,
            payload={"items": [{"type": "message", "id": "msg-partial"}]},
        )
        mock_provider.chat_stream_with_retry.reset_mock()
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(
                content="",
                reasoning_content="burned reasoning",
                finish_reason="length",
                provider_state=partial_state,
            ),
            LLMResponse(
                content="- [ephemeral] Line 1\n- [durable] Line ",
                finish_reason="length",
                provider_state=partial_state,
            ),
            LLMResponse(
                content="2",
                finish_reason="stop",
            ),
        ]
        native_result = await consolidator.summarize_provider_compaction(
            incoming_state,
            [{"role": "system", "content": "stable system"}, *sample_messages],
            runtime=high_effort_runtime,
            session_key="test:native-length",
            tools=tools,
            persist=False,
        )
        assert native_result == "- [ephemeral] Line 1\n- [durable] Line 2"
        c1, c2, c3 = mock_provider.chat_stream_with_retry.await_args_list
        assert c1.kwargs["reasoning_effort"] == "max"
        assert c2.kwargs["reasoning_effort"] == "low"
        assert c2.kwargs["provider_context"].conversation_state.payload == incoming_state.payload
        assert c3.kwargs["reasoning_effort"] == "low"
        assert c3.kwargs["provider_context"].conversation_state.payload == incoming_state.payload
        assert [m["role"] for m in c3.kwargs["provider_context"].conversation_state.pending_messages] == [
            "user",
            "assistant",
            "user",
        ]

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
    @pytest.mark.parametrize("resume", [False, True])
    async def test_idle_archive_uses_saved_context_count(self, tmp_path, mock_provider, runtime, resume):
        from nanobot.providers.base import LLMUsage

        rc, _ = _make_real_consolidator(tmp_path)
        runtime = replace(runtime, context_window_tokens=4096)
        session = rc.sessions.get_or_create("cli:idle")
        session.add_message("user", " hello" * 6000)
        session.add_message("assistant", "answered")
        # A turn finishing near the normal turn budget (4096 - 100 - 1024 = 2972) still fits
        # the archive window (4096 - 100 = 3996) once its reply and prompt delta are added.
        call = LLMUsage.reported(input_tokens=2950, output_tokens=10)
        session.metadata["_last_usage"] = (call + call).to_dict()
        session.provider_state = _provider_state()
        mock_provider.can_resume_conversation_state.return_value = resume
        rc.sessions.save(session)
        mock_provider.estimate_prompt_tokens.side_effect = lambda msgs, tools, model: (
            (6000 if any(" hello" in m["content"] for m in msgs) else 500), "test",
        )
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Checkpoint.")

        assert await rc.compact_idle_session(session.key, runtime=runtime) == "Checkpoint."
        req = mock_provider.chat_stream_with_retry.await_args.kwargs
        assert req["messages"] == _build_test_messages(history=session.get_text_history(), current_message=_ARCHIVE_PROMPT)
        counted = [call.args[0] for call in mock_provider.estimate_prompt_tokens.call_args_list]
        assert counted == [req["messages"][-2:], _build_test_messages(
            history=[], current_message=None, session_summary={"text": "Checkpoint."},
        )]
        if resume:
            assert req["provider_context"].conversation_state.pending_messages == req["messages"][-1:]
        else:
            assert not req["provider_context"] or req["provider_context"].conversation_state is None
        assert "_last_usage" not in (await rc.sessions.state.get(session.key)).metadata

    async def test_complete_checkpoint_uses_replay_budget_not_one_output_limit(self, tmp_path, mock_provider, runtime):
        rc, store = _make_real_consolidator(tmp_path)
        first = "- [ephemeral]" + " word" * 93 + "."
        last = "- [durable] Do not overwrite the backup. Code ALPHA-72."
        mock_provider.estimate_prompt_tokens.return_value = (500, "test")
        mock_provider.chat_stream_with_retry.side_effect = [
            LLMResponse(content=first, finish_reason="length"), LLMResponse(content="\n" + last),
        ]
        try:
            key = "cli:continued"
            await rc.sessions.state.import_messages(key, [{"role": "user", "content": "notes"}])
            assert await rc.compact_idle_session(key, runtime=runtime) == first + "\n" + last
            assert (await rc.sessions.state.get(key)).metadata["_last_summary"]["text"].endswith(last)
            assert store.read_unprocessed_history(0)[0]["content"].endswith(last)
        finally:
            await rc.sessions.state.aclose()

    @pytest.mark.parametrize("reason", ["length", "tools", "empty_length", "replay"])
    async def test_archive_checks_every_request_and_full_replay(self, tmp_path, mock_provider, runtime, reason):
        rc, store = _make_real_consolidator(tmp_path)
        runtime = replace(runtime, context_window_tokens=4096)
        key = "cli:oversized-archive"
        await rc.sessions.state.import_messages(key, [{"role": "user", "content": "notes"}])
        response = {
            "length": LLMResponse(content="- [ephemeral] First.\n- [durable] partial", finish_reason="length"),
            "empty_length": LLMResponse(content="", finish_reason="length"),
            "tools": LLMResponse(content=None, tool_calls=[ToolCallRequest(id="a", name="list_dir", arguments={})]),
            "replay": LLMResponse(content="Replacement checkpoint."),
        }[reason]
        mock_provider.chat_stream_with_retry.side_effect = [response, LLMResponse(content="Unexpected retry.")]
        mock_provider.estimate_prompt_tokens.side_effect = lambda m, _t, _model: (
            100 if len(m) == 3 and m[-1]["content"] == _ARCHIVE_PROMPT else 4000, "test",
        )
        try:
            with pytest.raises(ArchiveError, match="budget"):
                await rc.compact_idle_session(key, runtime=runtime)
            mock_provider.chat_stream_with_retry.assert_awaited_once()
            assert (await rc.sessions.state.get(key)).last_archived == 0
            assert store.read_unprocessed_history(0) == []
        finally:
            await rc.sessions.state.aclose()

    @pytest.mark.asyncio
    async def test_partial_session_archive_checks_replay_before_committing(self, tmp_path, mock_provider, runtime):
        from nanobot.providers.base import LLMUsage

        runtime = replace(runtime, context_window_tokens=4096)
        rc, store = _make_real_consolidator(tmp_path)
        session = rc.sessions.get_or_create("cli:replay")
        session.add_message("user", "before")
        session.commit_summary_checkpoint("Previous checkpoint.")
        session.add_message("user", "archive this")
        session.add_message("assistant", "retain this")
        session.provider_state = _provider_state()
        session.metadata["_last_usage"] = LLMUsage.reported(input_tokens=3950, output_tokens=10).to_dict()
        rc.sessions.save(session)
        mock_provider.can_resume_conversation_state.return_value = True
        mock_provider.supports_pre_request_compaction.return_value = False
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Replacement checkpoint.")

        def estimate(messages, _tools, _model):
            # The saved count + delta exceeds the archive budget (3996). The
            # new summary + retained reply exceeds only the chat budget (2972).
            return (3000 if "Replacement checkpoint." in messages[0]["content"] else 100), "test"

        mock_provider.estimate_prompt_tokens.side_effect = estimate
        try:
            with pytest.raises(ArchiveError, match="3000/2972"):
                await rc.compact_idle_session(session.key, runtime=runtime)
            mock_provider.chat_stream_with_retry.assert_awaited_once()
            request = mock_provider.chat_stream_with_retry.await_args.kwargs
            assert request["provider_context"] is None
            assert [m["content"] for m in request["messages"][1:-1]] == ["archive this"]
            assert store.read_unprocessed_history(0) == []
            reloaded = await rc.sessions.state.get(session.key)
            assert reloaded.last_archived == session.last_archived
            assert reloaded.metadata["_last_summary"]["text"] == "Previous checkpoint."
            assert reloaded.provider_state == session.provider_state
        finally:
            await rc.sessions.state.aclose()

    @pytest.mark.asyncio
    async def test_idle_archive_revokes_stale_usage_and_sizes_compacted_state(
        self, tmp_path, loop_factory, mock_provider, runtime,
    ):
        from nanobot.providers.base import LLMUsage

        runtime = replace(runtime, context_window_tokens=4096)
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Checkpoint.")

        # 1. Forking an early turn of a near-limit session must not inherit the tail's context count.
        rc, _ = _make_real_consolidator(tmp_path / "fork")
        try:
            source = await rc.sessions.state.get("cli:source")
            source.add_message("user", "short")
            source.add_message("assistant", "ok")
            source.add_message("user", "later huge turn")
            source.add_message("assistant", "done")
            source.metadata["_last_usage"] = LLMUsage.reported(input_tokens=3950, output_tokens=10).to_dict()
            await rc.sessions.state.finish_turn(source)
            await rc.sessions.state.fork("cli:source", "cli:forked", 1)
            mock_provider.estimate_prompt_tokens.return_value = (200, "test")
            assert await rc.compact_idle_session("cli:forked", runtime=runtime) == "Checkpoint."
        finally:
            await rc.sessions.state.aclose()

        # 2. External deliveries and imports revoke saved provider_state and _last_usage.
        for mode in ("delivery", "import"):
            rc, _ = _make_real_consolidator(tmp_path / mode)
            try:
                mock_provider.can_resume_conversation_state.return_value = True
                mock_provider.chat_stream_with_retry.reset_mock()
                s = await rc.sessions.state.get(f"telegram:{mode}")
                s.add_message("user", "initial")
                s.add_message("assistant", "reply")
                s.provider_state = _provider_state()
                s.metadata["_last_usage"] = LLMUsage.reported(input_tokens=3950, output_tokens=10).to_dict()
                await rc.sessions.state.finish_turn(s)
                if mode == "delivery":
                    header = await rc.sessions.state.get_header(s.key)
                    await rc.sessions.state.record_delivery(
                        s.key, "proactive alert", {"_channel_delivery": True},
                        expected_generation=header.generation,
                    )
                else:
                    await rc.sessions.state.import_messages(
                        s.key, [{"role": "user", "content": "imported question"}],
                    )
                mock_provider.estimate_prompt_tokens.return_value = (300, "test")
                assert await rc.compact_idle_session(s.key, runtime=runtime) == "Checkpoint."
                req = mock_provider.chat_stream_with_retry.await_args.kwargs
                assert not req["provider_context"] or req["provider_context"].conversation_state is None
                expected_tail = "proactive alert" if mode == "delivery" else "imported question"
                assert req["messages"][-2]["content"] == expected_tail
            finally:
                await rc.sessions.state.aclose()

        # 3. A resumed native state with compacted context_tokens is not blocked by pre-compaction usage.
        rc, _ = _make_real_consolidator(tmp_path / "compacted_state")
        try:
            mock_provider.can_resume_conversation_state.return_value = True
            mock_provider.chat_stream_with_retry.reset_mock()
            s = await rc.sessions.state.get("cli:compacted-state")
            s.add_message("user", " hello" * 6000)
            s.add_message("assistant", "compacted reply")
            state = _provider_state()
            state.payload["context_tokens"] = 400
            s.provider_state = state
            s.metadata["_last_usage"] = LLMUsage.reported(input_tokens=3950, output_tokens=10).to_dict()
            await rc.sessions.state.finish_turn(s)
            mock_provider.estimate_prompt_tokens.return_value = (150, "test")
            assert await rc.compact_idle_session(s.key, runtime=runtime) == "Checkpoint."
            req = mock_provider.chat_stream_with_retry.await_args.kwargs
            assert req["provider_context"].conversation_state is not None
        finally:
            await rc.sessions.state.aclose()

        # 4. In-request native compaction that commits a checkpoint clears stale context_tokens on _last_usage.
        compacted_state = ProviderConversationState(
            kind="openai_responses", provider="mock", model="test-model", version=1,
            payload={"items": [{"type": "compaction", "encrypted_content": "opaque"}]},
        )
        mock_provider.can_resume_conversation_state.return_value = True
        mock_provider.estimate_prompt_tokens.return_value = (200, "test")
        mock_provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(
                content="Final answer.",
                usage=LLMUsage.reported(input_tokens=3950, output_tokens=20),
                provider_state=compacted_state,
                provider_compaction_applied=True,
                provider_compaction_state=compacted_state,
                provider_compaction_scope="current_request",
            ),
            LLMResponse(content="Native summary."),
            LLMResponse(content="Idle summary."),
        ])
        loop = loop_factory(provider=mock_provider)
        try:
            loop.set_runtime_context_window(4096)
            await loop.process_direct("trigger native compaction", session_key="cli:native-turn")
            saved = await loop.sessions.state.get("cli:native-turn")
            saved_usage = LLMUsage.from_dict(saved.metadata.get("_last_usage"))
            assert saved_usage is not None
            assert saved_usage.input_tokens == 3950 and saved_usage.context_tokens is None
            assert await loop.consolidator.compact_idle_session("cli:native-turn", runtime=loop.llm_runtime()) == "Idle summary."
        finally:
            await loop.aclose()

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
        archive, replay = rc._build_messages.call_args_list[-2:]
        assert archive.kwargs["session_summary"]["text"] == first
        assert replay.kwargs["session_summary"]["text"] == second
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
        assert sent_content[1] == "\n\n".join(f"user-{i:02d}" for i in range(15))
        assert sent_content[2:-1] == [f"assistant-{i:02d}" for i in range(10)]
        assert [m["content"] for m in reloaded.messages[:15]] == [f"user-{i:02d}" for i in range(15)]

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
        rc._get_tool_definitions.return_value = tools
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
        rc._get_tool_definitions.return_value = two_tools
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

    @pytest.mark.parametrize("failure", ["cancel", "before_append", "partial_append", "after_append"])
    async def test_summary_journal_survives_cancel_and_io_failure(self, tmp_path, mock_provider, runtime, monkeypatch, failure):
        rc, store = _make_real_consolidator(tmp_path)
        key = "cli:pending-journal"
        await rc.sessions.state.import_messages(key, [{"role": "user", "content": "keep the receipts"}])
        mock_provider.chat_stream_with_retry.return_value = LLMResponse(content="Keep the receipts.")
        try:
            if failure == "cancel":
                started, release = asyncio.Event(), asyncio.Event()
                commit = rc.sessions.state.commit_summary

                async def pause_at_commit(*args, **kwargs):
                    await commit(*args, **kwargs)
                    started.set()
                    await release.wait()

                monkeypatch.setattr(rc.sessions.state, "commit_summary", pause_at_commit)
                task = asyncio.create_task(rc.compact_idle_session(key, runtime=runtime))
                await asyncio.wait_for(started.wait(), 5)
                task.cancel()
                release.set()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert len(store.read_unprocessed_history(0)) == 1
            else:
                append = store.append_history

                def fail(*args, **kwargs):
                    if failure == "after_append":
                        append(*args, **kwargs)
                    elif failure == "partial_append":
                        store.history_file.write_bytes(b'{"cursor":1,"content":"Keep the')
                    raise OSError("disk full")

                monkeypatch.setattr(store, "append_history", fail)
                with pytest.raises(OSError, match="disk full"):
                    await rc.compact_idle_session(key, runtime=runtime)
            assert (await rc.sessions.state.get(key)).last_archived == 1
        finally:
            await rc.sessions.state.aclose()

        rc, store = _make_real_consolidator(tmp_path)
        try:
            assert await rc.compact_idle_session(key, runtime=runtime) == ""
            assert await rc.compact_idle_session(key, runtime=runtime) == ""
            assert [e["content"] for e in store.read_unprocessed_history(0)] == ["Keep the receipts."]
            mock_provider.chat_stream_with_retry.assert_awaited_once()
        finally:
            await rc.sessions.state.aclose()

    @pytest.mark.asyncio
    async def test_idle_archive_does_not_journal_a_replaced_session(self, tmp_path, mock_provider, runtime):
        from nanobot.session.state import SessionConflictError

        rc, store = _make_real_consolidator(tmp_path)
        key = "cli:reset-during-archive"
        try:
            await rc.sessions.state.import_messages(key, [{"role": "user", "content": "old question"}])

            async def reset_during_archive(**_kwargs):
                await rc.sessions.state.reset(key)
                return LLMResponse(content="Stale summary.")

            mock_provider.chat_stream_with_retry.side_effect = reset_during_archive
            with pytest.raises(SessionConflictError):
                await rc.compact_idle_session(key, runtime=runtime)
            assert store.read_unprocessed_history(0) == []
        finally:
            await rc.sessions.state.aclose()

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
