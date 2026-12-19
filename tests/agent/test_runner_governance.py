from __future__ import annotations

import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from agent.session_helpers import make_agent_loop
from nanobot.agent.context import TranscriptInput
from nanobot.agent.context_governance import (
    BACKFILL_CONTENT,
    ContextCompactionState,
    ContextGovernanceConfig,
    ContextGovernor,
    ContextWindowExceededError,
    ModelRequestState,
    _request_extends_measured,
)
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.loop import AgentLoop
from nanobot.agent.memory import ArchiveError
from nanobot.agent.runner import AgentRunner, AgentRunSpec
from nanobot.agent.tools.filesystem import ReadFileTool
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import AgentDefaults, ModelPresetConfig
from nanobot.events import AgentEvent, ContextCompactionEvent, EventSink
from nanobot.providers.base import (
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.providers.conversation_state import ProviderConversationStateController
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.runtime_context import public_history_message
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import restore_runtime_checkpoint, runtime_checkpoint_is_well_formed
from nanobot.session.summary import SUMMARY_CONTINUATION_TEXT, is_summary_checkpoint

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


def _build_transcript(transcript: TranscriptInput) -> list[dict]:
    system = (
        transcript.session_summary["text"]
        if transcript.session_summary is not None
        else "system"
    )
    messages = [{"role": "system", "content": system}, *transcript.history]
    if transcript.current_message is not None:
        messages.append({"role": transcript.current_role, "content": transcript.current_message})
    return messages


def _governance_config(
    provider,
    tools,
    spec: AgentRunSpec,
) -> ContextGovernanceConfig:
    return ContextGovernanceConfig(
        provider=provider,
        model=spec.runtime.model,
        tools=tools,
        workspace=spec.workspace,
        session_key=spec.session_key,
        max_tool_result_chars=spec.max_tool_result_chars,
        context_window_tokens=spec.runtime.context_window_tokens,
        max_tokens=spec.runtime.generation.max_tokens,
    )


def _compaction_state(spec: AgentRunSpec) -> ContextCompactionState:
    assert spec.initial_messages is not None
    return ContextCompactionState.from_messages(
        spec.initial_messages,
        spec.consolidate_history,
        spec.consolidate_provider_compaction,
    )


def _empty_tools() -> MagicMock:
    tools = MagicMock()
    tools.get_definitions.return_value = []
    return tools


async def test_runner_event_emission_and_governance_error_propagation():
    # 1. Provider can emit events through provider_context.events without a runner-specific callback.
    event = AgentEvent()
    received = []

    async def observe(value):
        received.append(value)

    async def request(*, provider_context, **kwargs):
        await provider_context.events.emit(event)
        return LLMResponse(content="done")

    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = request
    await AgentRunner().run(make_run_spec(
        provider, model="test-model", tools=_empty_tools(), max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        initial_messages=[{"role": "user", "content": "hello"}],
        events=EventSink(observe),
    ))
    assert received.count(event) == 1

    # 2. Context governance failures propagate and prevent calling the provider.
    failing_provider = MagicMock()
    failing_provider.chat_stream_with_retry = AsyncMock()
    runner = AgentRunner()
    runner.context_governor.prepare_for_model = MagicMock(  # type: ignore[method-assign]
        side_effect=RuntimeError("boom")
    )
    with pytest.raises(RuntimeError, match="boom"):
        await runner.run(make_run_spec(
            failing_provider,
            initial_messages=[
                {"role": "system", "content": "system"},
                {"role": "user", "content": "hello"},
            ],
            tools=_empty_tools(),
            model="test-model",
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))
    failing_provider.chat_stream_with_retry.assert_not_awaited()


async def test_runner_history_summarization_and_governance_boundaries(monkeypatch):
    # 1. Summarizes prior history, clears resumed conversation_state, and preserves current input.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.can_resume_conversation_state.return_value = True
        prior_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="test-model",
            version=1,
            payload={"items": [{"type": "message", "role": "assistant"}]},
        )
        candidate_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="test-model",
            version=1,
            payload={"items": [{"type": "message", "role": "assistant", "fresh": True}]},
        )
        requests: list[tuple[list[dict], object]] = []

        async def request(*, messages, provider_context, **_kwargs):
            requests.append((messages, provider_context))
            return LLMResponse(content="done", provider_state=candidate_state)

        provider.chat_stream_with_retry = request
        old_answer = "old answer " * 2_000
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda _provider, _model, messages, _tools, *, prefix=None: (
                (600, "test-counter")
                if any(message.get("content") == old_answer for message in messages)
                else (100, "test-counter")
            ),
        )
        consolidate = AsyncMock(return_value="fresh checkpoint")
        previous = {"text": "existing checkpoint", "last_active": "2026-08-30T00:00:00"}

        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=None,
            transcript_input=TranscriptInput(
                history=[
                    {"role": "user", "content": "old question"},
                    {"role": "assistant", "content": old_answer},
                ],
                current_message="continue the current task",
                session_summary=previous,
            ),
            transcript_builder=_build_transcript,
            consolidate_history=consolidate,
            provider_state=prior_state,
            tools=_empty_tools(),
            model="test-model",
            context_window_tokens=1_624,
            max_tokens=100,
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))

        consolidate.assert_awaited_once_with(
            [
                {"role": "system", "content": "existing checkpoint"},
                {"role": "user", "content": "old question"},
                {"role": "assistant", "content": old_answer},
            ],
            None,
        )
        assert requests[0][0] == [
            {"role": "system", "content": "fresh checkpoint"},
            {"role": "user", "content": "continue the current task"},
        ]
        assert requests[0][1].conversation_state is None
        assert result.provider_state == candidate_state
        assert result.summary_checkpoint is not None
        assert result.summary_checkpoint.summary == "fresh checkpoint"
        assert result.summary_checkpoint.transcript_boundary == 3
        assert any(message.get("content") == old_answer for message in result.messages)

    # 2. Governs (backfills missing tool results in) history before summarizing it.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.can_resume_conversation_state.return_value = False
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda _provider, _model, messages, _tools, *, prefix=None: (
                (100, "test-counter")
                if messages[0].get("content") == "fresh checkpoint"
                else (600, "test-counter")
            ),
        )
        consolidate = AsyncMock(return_value="fresh checkpoint")

        await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=None,
            transcript_input=TranscriptInput(
                history=[
                    {"role": "user", "content": "inspect"},
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "call-missing",
                            "type": "function",
                            "function": {"name": "inspect", "arguments": "{}"},
                        }],
                    },
                ],
                current_message="continue",
            ),
            transcript_builder=_build_transcript,
            consolidate_history=consolidate,
            tools=_empty_tools(),
            model="test-model",
            context_window_tokens=1_624,
            max_tokens=100,
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))

        summarized = consolidate.await_args.args[0]
        assert [message["role"] for message in summarized] == [
            "system", "user", "assistant", "tool",
        ]
        assert summarized[-1]["tool_call_id"] == "call-missing"
        assert summarized[-1]["content"] == BACKFILL_CONTENT

    # 3. Keeps the active tool exchange outside the summarized prefix and preserves full tool result.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.can_resume_conversation_state.return_value = False
        responses = [
            LLMResponse(
                content=None, usage=LLMUsage.reported(input_tokens=100, output_tokens=4),
                tool_calls=[ToolCallRequest(id="call-1", name="inspect", arguments={})],
            ),
            LLMResponse(content="done"),
        ]
        tool_requests: list[list[dict]] = []

        async def record_request(*, messages, **_kwargs):
            tool_requests.append(messages)
            return responses.pop(0)

        provider.chat_stream_with_retry = record_request
        tools = _empty_tools()
        full_result = "tool-result:" + ("x" * 4_000)
        tools.execute = AsyncMock(return_value=full_result)

        def estimate_tool(_provider, _model, messages, _tools, *, prefix=None):
            has_tool_result = any(message.get("role") == "tool" for message in messages)
            has_old_system = any(
                message.get("role") == "system" and message.get("content") == "system"
                for message in messages
            )
            return (600 if has_tool_result and has_old_system else 100, "test-counter")

        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            estimate_tool,
        )
        consolidate = AsyncMock(return_value="fresh checkpoint")

        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=None,
            transcript_input=TranscriptInput(history=[], current_message="inspect the project"),
            transcript_builder=_build_transcript,
            consolidate_history=consolidate,
            tools=tools,
            model="test-model",
            context_window_tokens=1_624,
            max_tokens=100,
            max_iterations=2,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))

        consolidate.assert_awaited_once()
        history, prefix = consolidate.await_args.args
        assert history == prefix.messages == tool_requests[0]
        assert prefix.input_tokens == 100
        assert [m["role"] for m in history] == ["system", "user"]
        assert [message["role"] for message in tool_requests[1]] == [
            "system", "user", "assistant", "tool",
        ]
        assert tool_requests[1][1]["content"] == SUMMARY_CONTINUATION_TEXT
        assert tool_requests[1][-1]["content"] == full_result
        assert result.summary_checkpoint is not None
        assert result.summary_checkpoint.transcript_boundary == 2
        assert any(message.get("content") == full_result for message in result.messages)

    # 4. Repeated context pressure advances summary boundary and emits distinct compaction IDs.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.can_resume_conversation_state.return_value = False
        provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call-1", name="inspect", arguments={})],
            ),
            LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call-2", name="inspect", arguments={})],
            ),
            LLMResponse(content="done"),
        ])
        tools = _empty_tools()
        tools.execute = AsyncMock(side_effect=["result-1", "result-2"])

        def estimate_repeated(_provider, _model, messages, _tools, *, prefix=None):
            system = messages[0].get("content")
            contents = {message.get("content") for message in messages}
            if "result-2" in contents:
                return (100 if system == "checkpoint-2" else 600, "test-counter")
            if "result-1" in contents:
                return (100 if system == "checkpoint-1" else 600, "test-counter")
            return 100, "test-counter"

        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            estimate_repeated,
        )
        consolidate = AsyncMock(side_effect=["checkpoint-1", "checkpoint-2"])
        compaction_events: list[ContextCompactionEvent] = []

        async def observe_compaction(event: ContextCompactionEvent) -> None:
            if isinstance(event, ContextCompactionEvent):
                compaction_events.append(event)

        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=None,
            transcript_input=TranscriptInput(history=[], current_message="inspect"),
            transcript_builder=_build_transcript,
            consolidate_history=consolidate,
            tools=tools,
            model="test-model",
            context_window_tokens=1_624,
            max_tokens=100,
            max_iterations=3,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            events=EventSink(observe_compaction),
        ))

        assert consolidate.await_count == 2
        second_prefix = consolidate.await_args_list[1].args[0]
        assert second_prefix[0]["content"] == "checkpoint-1"
        assert any(message.get("content") == "result-1" for message in second_prefix)
        assert result.final_content == "done"
        assert result.summary_checkpoint is not None
        assert result.summary_checkpoint.summary == "checkpoint-2"
        assert result.summary_checkpoint.transcript_boundary == 4
        assert [event.phase for event in compaction_events] == [
            "started", "succeeded", "started", "succeeded",
        ]
        assert all(event.reason == "context_pressure" for event in compaction_events)
        first_id, second_id = compaction_events[0].compaction_id, compaction_events[2].compaction_id
        assert first_id == compaction_events[1].compaction_id
        assert second_id == compaction_events[3].compaction_id
        assert first_id != second_id


async def test_runner_rejects_unfit_context_windows_and_hook_mutations(monkeypatch):
    # 1. Oversized delta without summarizable history raises ContextWindowExceededError.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock()
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda *_args, **_kwargs: (600, "test-counter"),
        )
        consolidate = AsyncMock(return_value=None)

        with pytest.raises(ContextWindowExceededError):
            await AgentRunner().run(make_run_spec(
                provider,
                initial_messages=None,
                transcript_input=TranscriptInput(
                    history=[],
                    current_message="current input is the entire oversized delta",
                ),
                transcript_builder=_build_transcript,
                consolidate_history=consolidate,
                tools=_empty_tools(),
                model="test-model",
                context_window_tokens=1_624,
                max_tokens=100,
                max_iterations=1,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            ))

        consolidate.assert_awaited_once_with(
            [{"role": "system", "content": "system"}],
            None,
        )
        provider.chat_stream_with_retry.assert_not_awaited()

    # 2. Refuses checkpoint that still cannot fit alongside intact current delta.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unexpected"))
        old_answer = "old answer"
        current_input = "current input must remain intact"

        def estimate_unfit(_provider, _model, messages, _tools, *, prefix=None):
            contents = {message.get("content") for message in messages}
            if old_answer in contents or current_input in contents:
                return 600, "test-counter"
            return 100, "test-counter"

        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            estimate_unfit,
        )
        consolidate = AsyncMock(return_value="small checkpoint")

        with pytest.raises(ContextWindowExceededError):
            await AgentRunner().run(make_run_spec(
                provider,
                initial_messages=None,
                transcript_input=TranscriptInput(
                    history=[{"role": "assistant", "content": old_answer}],
                    current_message=current_input,
                ),
                transcript_builder=_build_transcript,
                consolidate_history=consolidate,
                tools=_empty_tools(),
                model="test-model",
                context_window_tokens=1_624,
                max_tokens=100,
                max_iterations=1,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            ))

        summarized = consolidate.await_args.args[0]
        assert all(message.get("content") != current_input for message in summarized)
        provider.chat_stream_with_retry.assert_not_awaited()

    # 3. Governs oversized messages injected by a before_iteration hook.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unexpected"))
        oversized = "hook-added-oversized-message"
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda _provider, _model, messages, _tools, *, prefix=None: (
                (2_000, "test-counter")
                if any(oversized in str(message.get("content")) for message in messages)
                else (100, "test-counter")
            ),
        )

        class MutatingHook(AgentHook):
            async def before_iteration(self, context: AgentHookContext) -> None:
                context.messages.append({"role": "user", "content": oversized})

        with pytest.raises(ContextWindowExceededError):
            await AgentRunner().run(make_run_spec(
                provider,
                initial_messages=[{"role": "user", "content": "hello"}],
                tools=_empty_tools(),
                model="local-model",
                context_window_tokens=1_624,
                max_tokens=100,
                max_iterations=1,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                hook=MutatingHook(),
            ))
        provider.chat_stream_with_retry.assert_not_awaited()

    # 4. Refuses oversized resumed provider state when no compactor is configured.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        provider.can_resume_conversation_state.return_value = True
        captured_contexts = []

        async def chat_stream_with_retry(*, provider_context=None, **_kwargs):
            captured_contexts.append(provider_context)
            return LLMResponse(
                content="done",
                usage=LLMUsage.reported(input_tokens=100, output_tokens=10),
            )

        provider.chat_stream_with_retry = chat_stream_with_retry
        current_message = {"role": "user", "content": "new delta"}
        saved_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="local-model",
            version=1,
            payload={
                "items": [{"type": "reasoning", "encrypted_content": "opaque"}],
                "context_tokens": 450,
            },
            pending_messages=[current_message],
        )
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda *_args, **_kwargs: (100, "test-counter"),
        )
        mp.setattr(
            "nanobot.providers.conversation_state.estimate_prompt_tokens_chain",
            lambda *_args, **_kwargs: (100, "test-counter"),
        )

        with pytest.raises(ContextWindowExceededError) as exc_info:
            await AgentRunner().run(make_run_spec(
                provider,
                initial_messages=[current_message],
                tools=_empty_tools(),
                model="local-model",
                context_window_tokens=1_624,
                max_tokens=100,
                max_iterations=1,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                provider_state=saved_state,
            ))

        assert exc_info.value.estimated_tokens == 550
        assert exc_info.value.source == "resumed provider state plus pending messages"
        assert captured_contexts == []

    # 5. Refuses oversized requests without compactor and reports exact input_budget (including 0 clamp).
    for context_window_tokens, expected_budget in ((1_624, 500), (1_000, 0)):
        with monkeypatch.context() as mp:
            provider = MagicMock(spec=LLMProvider)
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unexpected"))
            mp.setattr(
                "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
                lambda *_args, **_kwargs: (2_000, "test-counter"),
            )

            with pytest.raises(ContextWindowExceededError) as exc_info:
                await AgentRunner().run(make_run_spec(
                    provider,
                    initial_messages=[
                        {"role": "system", "content": "oversized system"},
                        {"role": "user", "content": "oversized user"},
                    ],
                    tools=_empty_tools(),
                    model="local-model",
                    context_window_tokens=context_window_tokens,
                    max_tokens=100,
                    max_iterations=1,
                    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                ))

            assert exc_info.value.estimated_tokens == 2_000
            assert exc_info.value.input_budget == expected_budget, f"window={context_window_tokens}"
            provider.chat_stream_with_retry.assert_not_awaited()


async def test_native_provider_compaction_boundaries_and_failure_semantics(monkeypatch):
    # 1. Native compaction honors provider_compaction_scope boundary and event deduplication.
    for scope, expected_contents, expected_boundary in (
        ("prior_context", ["system", "accepted question", "accepted answer"], 3),
        (
            "current_request",
            ["system", "accepted question", "accepted answer", "inspect the project"],
            4,
        ),
    ):
        with monkeypatch.context() as mp:
            provider = MagicMock(spec=LLMProvider)
            provider.can_resume_conversation_state.return_value = False
            compacted_state = ProviderConversationState(
                kind="openai_responses",
                provider="openai:test",
                model="test-model",
                version=1,
                payload={"items": [{"type": "compaction", "encrypted_content": "opaque"}]},
            )
            provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call-1", name="inspect", arguments={})],
                    provider_compaction_applied=True,
                    provider_compaction_state=compacted_state,
                    provider_compaction_scope=scope,
                    provider_compaction_event_id="native-already-reported" if scope == "prior_context" else None,
                ),
                LLMResponse(content="done"),
            ])
            tools = _empty_tools()
            tools.execute = AsyncMock(return_value="complete tool result")
            mp.setattr(
                "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
                lambda *_args, prefix=None: (100, "test-counter"),
            )
            consolidate = AsyncMock(return_value="portable checkpoint")
            consolidate_native = AsyncMock(return_value="portable checkpoint")
            save_checkpoint = AsyncMock()
            compaction_events: list[ContextCompactionEvent] = []

            async def observe_compaction(event: ContextCompactionEvent, _events=compaction_events) -> None:
                if isinstance(event, ContextCompactionEvent):
                    _events.append(event)

            result = await AgentRunner().run(make_run_spec(
                provider,
                initial_messages=None,
                transcript_input=TranscriptInput(
                    history=[
                        {"role": "user", "content": "accepted question"},
                        {"role": "assistant", "content": "accepted answer"},
                    ],
                    current_message="inspect the project",
                ),
                transcript_builder=_build_transcript,
                consolidate_history=consolidate,
                consolidate_provider_compaction=consolidate_native,
                checkpoint_callback=save_checkpoint,
                tools=tools,
                model="test-model",
                context_window_tokens=1_624,
                max_tokens=100,
                max_iterations=2,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                events=EventSink(observe_compaction),
            ))

            consolidate.assert_not_awaited()
            consolidate_native.assert_awaited_once()
            assert consolidate_native.await_args.args[0] == compacted_state, f"scope={scope}"
            assert [
                message["content"] for message in consolidate_native.await_args.args[1]
            ] == expected_contents, f"scope={scope}"
            assert result.summary_checkpoint is not None
            assert result.summary_checkpoint.transcript_boundary == expected_boundary
            checkpoints = [call.args[0] for call in save_checkpoint.await_args_list]
            assert checkpoints[0]["phase"] == "model_input"
            assert [item["summary_checkpoint"] for item in checkpoints if "summary_checkpoint" in item] == [
                result.summary_checkpoint,
            ]
            assert result.provider_compaction_applied is True
            assert any(message.get("content") == "inspect the project" for message in result.messages)
            assert any(message.get("content") == "complete tool result" for message in result.messages)
            assert [event.phase for event in compaction_events] == (
                [] if scope == "prior_context" else ["succeeded"]
            )
            assert all(event.reason == "provider_native" for event in compaction_events)

    # 2. Failure or cancellation during native checkpoint consolidation never relabels completed compaction.
    for error in (RuntimeError("checkpoint failed"), asyncio.CancelledError()):
        with monkeypatch.context() as mp:
            provider = MagicMock(spec=LLMProvider)
            provider.can_resume_conversation_state.return_value = False
            compacted = ProviderConversationState(
                kind="openai_responses", provider="openai:test", model="test-model", version=1,
                payload={"items": [{"type": "compaction", "encrypted_content": "opaque"}]},
            )
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
                content="done", provider_compaction_applied=True,
                provider_compaction_state=compacted, provider_compaction_scope="current_request",
            ))
            mp.setattr(
                "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
                lambda *_args, prefix=None: (100, "test-counter"),
            )
            notices: list[ContextCompactionEvent] = []

            async def observe(event, _notices=notices) -> None:
                if isinstance(event, ContextCompactionEvent):
                    _notices.append(event)

            async def fail_consolidate(*_args, _notices=notices, _err=error):
                assert [notice.phase for notice in _notices] == ["succeeded"]
                raise _err

            with pytest.raises(type(error)):
                await AgentRunner().run(make_run_spec(
                    provider, initial_messages=None,
                    transcript_input=TranscriptInput(history=[], current_message="question"),
                    transcript_builder=_build_transcript, consolidate_provider_compaction=fail_consolidate,
                    tools=_empty_tools(), model="test-model", context_window_tokens=1_624,
                    max_tokens=100, max_iterations=1, max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                    events=EventSink(observe),
                ))
            assert [notice.phase for notice in notices] == ["succeeded"]
            assert all(notice.reason == "provider_native" for notice in notices)

    # 3. Provider compaction invalidates cached request usage while non-compacted responses retain it.
    provider = MagicMock(spec=LLMProvider)
    tools = _empty_tools()
    for applied, expected_usage in ((True, None), (False, 900)):
        spec = make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "previous request"}],
            tools=tools,
            model="local-model",
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        )
        state = ModelRequestState(
            config=_governance_config(provider, tools, spec),
            conversation=ProviderConversationStateController(
                provider=provider, model=spec.runtime.model, messages=spec.initial_messages,
            ),
            compaction=_compaction_state(spec),
            messages=spec.initial_messages,
            tool_definitions=[],
        )
        usage = await AgentRunner()._record_request_usage(
            spec,
            state,
            LLMResponse(
                content="done",
                usage=LLMUsage.reported(input_tokens=900, output_tokens=10),
                provider_compaction_applied=applied,
            ),
        )
        assert usage.input_tokens == 900
        if expected_usage is None:
            assert state.usage is None
        else:
            assert state.usage is not None
            assert state.usage.input_tokens == expected_usage


async def test_runner_recovers_oversized_file_read_delta(tmp_path, monkeypatch, byte_encoding, cl100k_encoding):
    cases = (
        (200_000, 1, True),
        (100_000, 2, True),
        (40_000, 2, False),
    )
    for index, (context_window, omitted_count, use_bytes) in enumerate(cases):
        case_dir = tmp_path / f"case_{index}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            encoding = byte_encoding if use_bytes else cl100k_encoding
            mp.setattr("nanobot.utils.token_encoding._encoding", encoding)
            paths = [case_dir / f"result-{file_idx}.json" for file_idx in range(3)]
            for path in paths:
                path.write_text("record, " * 10_000, encoding="utf-8")
            tools = ToolRegistry()
            tools.register(ReadFileTool(workspace=case_dir, allowed_dir=case_dir))
            provider = MagicMock(spec=LLMProvider)
            provider.can_resume_conversation_state.return_value = True
            provider_state = ProviderConversationState(
                kind="openai_responses", provider="openai:test", model="test-model",
                version=1, payload={"items": []},
            )
            calls = [
                ToolCallRequest(id=f"read-{file_idx}", name="read_file", arguments={
                    "path": str(path), "limit": 20,
                })
                for file_idx, path in enumerate(paths)
            ]
            provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(content=None, tool_calls=calls, provider_state=provider_state),
                LLMResponse(content=None, tool_calls=[ToolCallRequest(
                    id="reread", name="read_file", arguments=calls[0].arguments,
                )], provider_state=provider_state),
                LLMResponse(content="done"),
            ])
            consolidate = AsyncMock(return_value="small checkpoint")
            phases: list[str] = []

            async def observe(event, _phases=phases):
                if isinstance(event, ContextCompactionEvent):
                    _phases.append(event.phase)

            result = await AgentRunner().run(make_run_spec(
                provider, tools=tools, model="test-model", workspace=case_dir,
                initial_messages=None,
                transcript_input=TranscriptInput(history=[], current_message="inspect the files"),
                transcript_builder=_build_transcript,
                consolidate_history=consolidate,
                context_window_tokens=context_window, max_tokens=8192, max_iterations=3,
                max_tool_result_chars=16_000, concurrent_tools=True,
                events=EventSink(observe),
            ))

            ctx = f"window={context_window}, omitted={omitted_count}, use_bytes={use_bytes}"
            assert result.final_content == "done", ctx
            requests = provider.chat_stream_with_retry.await_args_list
            delivered = [m for m in requests[1].kwargs["messages"] if m["role"] == "tool"]
            assert all("read_file result was not sent" in m["content"] for m in delivered[:omitted_count]), ctx
            assert "offset" in delivered[0]["content"] and "JSON" in delivered[0]["content"], ctx
            assert all("record, " * 10_000 in m["content"] for m in delivered[omitted_count:]), ctx
            assert all(r.kwargs["provider_context"].conversation_state is None for r in requests[1:]), ctx
            assert "record, " * 10_000 in requests[2].kwargs["messages"][-1]["content"], ctx
            saved_results = [m for m in result.messages if m["role"] == "tool"]
            assert [m["content"] for m in saved_results[:3]] == [m["content"] for m in delivered], ctx
            assert "record, " * 10_000 in saved_results[3]["content"], ctx
            assert phases == ["started", "succeeded", "started", "succeeded"], ctx
            assert consolidate.await_count == 2, ctx
            assert not any(m["role"] == "tool" for m in consolidate.await_args_list[0].args[0]), ctx
            assert all(path.read_text(encoding="utf-8") == "record, " * 10_000 for path in paths), ctx
            assert not (case_dir / ".nanobot" / "tool-results").exists(), ctx


async def test_file_reads_that_fit_each_round_are_not_omitted(tmp_path, monkeypatch, byte_encoding, cl100k_encoding):
    cases = (
        (False, True, 200_000),
        (False, False, 40_000),
        (True, False, 200_000),
    )
    for index, (use_bytes, same_round, context_window) in enumerate(cases):
        case_dir = tmp_path / f"case_{index}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            encoding = byte_encoding if use_bytes else cl100k_encoding
            mp.setattr("nanobot.utils.token_encoding._encoding", encoding)
            paths = [case_dir / f"result-{file_idx}.json" for file_idx in range(3)]
            for path in paths:
                path.write_text("record, " * 10_000, encoding="utf-8")
            tools = ToolRegistry()
            tools.register(ReadFileTool(workspace=case_dir, allowed_dir=case_dir))
            calls = [
                ToolCallRequest(id=f"read-{file_idx}", name="read_file", arguments={"path": str(path)})
                for file_idx, path in enumerate(paths)
            ]
            provider = MagicMock(spec=LLMProvider)
            provider.chat_stream_with_retry = AsyncMock(side_effect=[
                *(LLMResponse(content=None, tool_calls=batch)
                  for batch in ([calls] if same_round else [[call] for call in calls])),
                LLMResponse(content="done"),
            ])
            result = await AgentRunner().run(make_run_spec(
                provider, tools=tools, model="test-model", workspace=case_dir,
                initial_messages=None,
                transcript_input=TranscriptInput(history=[], current_message="inspect the files"),
                transcript_builder=_build_transcript,
                consolidate_history=AsyncMock(return_value="small checkpoint"),
                context_window_tokens=context_window, max_tokens=8192, max_iterations=4,
                max_tool_result_chars=16_000,
            ))
            ctx = f"use_bytes={use_bytes}, same_round={same_round}, window={context_window}"
            assert result.final_content == "done", ctx
            delivered = [
                message
                for request in provider.chat_stream_with_retry.await_args_list
                for message in request.kwargs["messages"]
                if message["role"] == "tool"
            ]
            assert {message["tool_call_id"] for message in delivered} == {call.id for call in calls}, ctx
            assert all("record, " * 10_000 in message["content"] for message in delivered), ctx
            assert all("record, " * 10_000 in m["content"] for m in result.messages if m["role"] == "tool"), ctx
            assert all(
                request.kwargs["tools"] == tools.get_definitions()
                for request in provider.chat_stream_with_retry.await_args_list
            ), ctx


@pytest.mark.parametrize("stop", [
    "normal", "first_request", "mid_request", "later_response", "archive_error", "does_not_fit", "second_summary",
])
async def test_portable_compaction_survives_restart(tmp_path, monkeypatch, stop):
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.generation = GenerationSettings(max_tokens=100)
    later_failure = stop in {"archive_error", "does_not_fit"}
    answered = stop in {"normal", "later_response"}
    calls = [] if stop == "first_request" else ["A", "B"]
    if later_failure or stop == "second_summary":
        calls.append("C")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        *(LLMResponse(content=None, tool_calls=[ToolCallRequest(c, "read_file", {"path": c})]) for c in calls),
        LLMResponse(content="done") if answered else RuntimeError("simulated crash"),
    ])
    consolidate = AsyncMock(side_effect=[
        "portable summary", ArchiveError("archive unavailable") if stop == "archive_error" else "second summary",
    ])

    def estimate(_provider, _model, messages, _tools, *, prefix=None):
        contents = [m.get("content") for m in messages]
        pressure = stop == "first_request" or "result B" in contents
        oversized = (pressure and "portable summary" not in contents[0]) or "result C" in contents
        if stop == "second_summary" and "second summary" in contents[0]:
            oversized = False
        return (600 if oversized else 100), "counter"

    monkeypatch.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
    loop = make_agent_loop(
        workspace=tmp_path, bus=MessageBus(), provider=provider, model="test-model", context_window_tokens=1_624,
    )
    monkeypatch.setattr(loop.consolidator, "summarize_transcript", consolidate)
    monkeypatch.setattr(loop.tools.get("read_file"), "execute", AsyncMock(side_effect=[f"result {c}" for c in calls]))
    if stop == "later_response":  # Crash after the final-response checkpoint but before finish_turn.
        monkeypatch.setattr(loop, "_persist_turn", AsyncMock(side_effect=RuntimeError("simulated crash")))
    key = "test:compact-restart"
    try:
        session = await loop.sessions.state.get(key)
        session.add_message("user", "old question")
        session.add_message("assistant", "old answer")
        await loop.sessions.state.finish_turn(session)
        run = loop.process_direct("current task", session_key=key)
        if stop == "normal":
            await run
        elif later_failure:
            with pytest.raises(ArchiveError if stop == "archive_error" else ContextWindowExceededError):
                await run
        else:
            with pytest.raises(RuntimeError, match="simulated crash"):
                await run
    finally:
        await loop.aclose()

    reopened = SessionManager(tmp_path)
    try:
        saved = await reopened.state.get(key)
        if not later_failure and stop != "normal":
            checkpoint = saved.metadata["runtime_checkpoint"]
            assert checkpoint["phase"] == ("final_response" if stop == "later_response" else "model_input")
            assert runtime_checkpoint_is_well_formed(checkpoint)
            assert restore_runtime_checkpoint(saved)
            await reopened.state.finish_turn(saved)
        assert not restore_runtime_checkpoint(saved)
        assert saved.metadata["_last_summary"]["text"] == ("second summary" if stop == "second_summary" else "portable summary")
        raw = [public_history_message(m) for m in saved.messages if not is_summary_checkpoint(m)]
        assert [m["content"] for m in raw[:3]] == ["old question", "old answer", "current task"]
        replay = saved.get_history(include_runtime_context=False)
        if stop == "first_request":
            assert [m["content"] for m in replay] == ["current task"]
        else:
            suffix = calls[2:] if stop == "second_summary" else calls[1:]
            for view, expected in [(raw, calls), (replay, suffix)]:
                assert [c["id"] for m in view for c in m.get("tool_calls", [])] == expected
                assert [m["content"] for m in view if m["role"] == "tool"] == [f"result {c}" for c in expected]
            assert replay[-1]["content"] == ("done" if answered else f"result {calls[-1]}")
    finally:
        await reopened.state.aclose()


@pytest.mark.parametrize("interrupt_after_fit", [False, True])
async def test_archive_retry_preserves_pending_file_read_boundary(tmp_path, monkeypatch, interrupt_after_fit):
    # With the suite's offline byte tokenizer each read fits on its own, but not the batch.
    payloads = {
        "accepted": "already seen", "large": "large record; " * 5_000, "small": "small record; " * 3_000,
    }
    for name, content in payloads.items():
        (tmp_path / name).write_text(content, encoding="utf-8")

    def read(name):
        return ToolCallRequest(name, "read_file", {"path": str(tmp_path / name)})

    def results(messages):
        return {m["tool_call_id"]: m["content"] for m in messages if m["role"] == "tool"}

    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[read("accepted")]),
        LLMResponse(content=None, tool_calls=[read("large"), read("small")]),
        *([RuntimeError("interrupted after fitting")] if interrupt_after_fit else []),
        LLMResponse(content="retried"), LLMResponse(content="done"),
    ])
    archive = AsyncMock(side_effect=[ArchiveError("archive unavailable"), "accepted history summary"])

    def open_loop():
        loop = make_agent_loop(
            workspace=tmp_path, bus=MessageBus(), provider=provider, model="test-model", context_window_tokens=100_000,
        )
        monkeypatch.setattr(loop.consolidator, "summarize_transcript", archive)
        read_file = loop.tools.get("read_file")
        execute = AsyncMock(wraps=read_file.execute)
        monkeypatch.setattr(read_file, "execute", execute)
        return loop, execute

    key = "test:pending-read-retry"
    loop, execute = open_loop()
    try:
        with pytest.raises(ArchiveError, match="archive unavailable"):
            await loop.process_direct("inspect the files", session_key=key)
        assert provider.chat_stream_with_retry.await_count == 2
        assert execute.await_count == 3
    finally:
        await loop.aclose()

    loop, execute = open_loop()
    try:
        # An idle scan or /new archive between the failed turn and the retry cannot archive unread bodies.
        assert await loop.consolidator.compact_idle_session(key, runtime=loop.llm_runtime()) == ""
        snapshot = await loop.sessions.state.read_replay(key)
        assert snapshot is not None
        raw_archive = AsyncMock(return_value="reset summary")
        with monkeypatch.context() as mp:
            mp.setattr(loop.consolidator.archiver, "archive", raw_archive)
            assert await loop.consolidator.archive_session(
                snapshot, archive_end=snapshot.total_message_count, runtime=loop.llm_runtime(),
            ) == "reset summary"
        assert list(results(raw_archive.await_args.kwargs["history"])) == ["accepted"]

        if not interrupt_after_fit:
            checkpointed = deepcopy(snapshot)
            unfitted_idx = checkpointed.unfitted_tool_batch()
            assert unfitted_idx is not None
            checkpointed.commit_summary_checkpoint(
                "prior checkpoint", insert_at=checkpointed.message_offset + unfitted_idx,
            )
            turn_history, batch = checkpointed.get_turn_history(extend_to_user=False)
            assert batch is not None and batch.transcript_boundary == 1
            assert turn_history[0]["role"] == "user"
            assert turn_history[1]["role"] == "assistant"
        if interrupt_after_fit:
            with pytest.raises(RuntimeError, match="interrupted after fitting"):
                await loop.process_direct("retry", session_key=key)
            execute.assert_not_awaited()
            await loop.aclose()
            loop, execute = open_loop()
        await loop.process_direct("retry", session_key=key)
        assert archive.await_count == 2
        for attempt in archive.await_args_list:
            archived = results(attempt.args[0])
            assert list(archived) == ["accepted"]
            assert payloads["accepted"] in archived["accepted"]

        request = provider.chat_stream_with_retry.await_args.kwargs["messages"]
        assert request[1]["role"] == "user"
        delivered = results(request)
        assert set(delivered) == {"large", "small"}
        assert "read_file result was not sent" in delivered["large"]
        assert "large record; " not in delivered["large"]
        assert payloads["small"] in delivered["small"]

        await loop.process_direct("what did you see?", session_key=key)
        assert provider.chat_stream_with_retry.await_count == 4 + int(interrupt_after_fit)
        session = await loop.sessions.state.get(key)
        assert payloads["large"] in results(session.messages)["large"]
        replay = provider.chat_stream_with_retry.await_args.kwargs["messages"]
        assert results(replay) == delivered
        assert not any("large record; " in str(m.get("content")) for m in replay)
        assert archive.await_count == 2
        execute.assert_not_awaited()
    finally:
        await loop.aclose()


async def test_recovered_file_read_results_survive_session_replay(tmp_path):
    for structured_transcript in (True, False):
        case_dir = tmp_path / f"structured_{structured_transcript}"
        workspace = case_dir / "workspace"
        workspace.mkdir(parents=True)
        paths = [workspace / f"result-{index}.json" for index in range(3)]
        for path in paths:
            path.write_text("record, " * 10_000, encoding="utf-8")
        tools = ToolRegistry()
        tools.register(ReadFileTool(workspace=workspace, allowed_dir=workspace))
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content=None, tool_calls=[
                ToolCallRequest(id=f"read-{index}", name="read_file", arguments={
                    "path": str(path), "limit": 20,
                })
                for index, path in enumerate(paths)
            ]),
            LLMResponse(content="Please select one file to inspect first."),
        ])
        consolidate = AsyncMock(return_value="small checkpoint")
        transcript = TranscriptInput(history=[], current_message="inspect the files")
        result = await AgentRunner().run(make_run_spec(
            provider, tools=tools, model="test-model", workspace=workspace,
            initial_messages=None if structured_transcript else _build_transcript(transcript),
            transcript_input=transcript if structured_transcript else None,
            transcript_builder=_build_transcript if structured_transcript else None,
            consolidate_history=consolidate,
            context_window_tokens=200_000, max_tokens=8192, max_iterations=2,
            max_tool_result_chars=16_000, concurrent_tools=True,
        ))
        assert result.final_content == "Please select one file to inspect first."
        assert consolidate.await_count == 1
        delivered = [
            message for message in provider.chat_stream_with_retry.await_args.kwargs["messages"]
            if message["role"] == "tool"
        ]
        assert "read_file result was not sent" in delivered[0]["content"]

        sessions_root = case_dir / "sessions"
        manager = SessionManager(workspace, sessions_root=sessions_root)
        session = manager.get_or_create("test:file-replay")
        AgentLoop.__new__(AgentLoop)._save_turn(
            session, result.messages, skip=1, summary_checkpoint=result.summary_checkpoint,
        )
        manager.save(session)
        reopened = SessionManager(workspace, sessions_root=sessions_root).read_session_snapshot(session.key)
        assert reopened is not None
        reopened.add_message("user", "which files are still pending?")
        replayed = [message for message in reopened.get_history() if message["role"] == "tool"]
        assert replayed == delivered
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="ready"))
        consolidate.reset_mock()
        followup = await AgentRunner().run(make_run_spec(
            provider, tools=tools, model="test-model", workspace=workspace,
            initial_messages=None,
            transcript_input=TranscriptInput(
                history=reopened.get_history(), current_message=None,
                session_summary=reopened.metadata["_last_summary"],
            ),
            transcript_builder=_build_transcript,
            consolidate_history=consolidate,
            context_window_tokens=200_000, max_tokens=8192, max_iterations=1,
            max_tool_result_chars=16_000,
        ))
        assert followup.final_content == "ready"
        consolidate.assert_not_awaited()
        request = provider.chat_stream_with_retry.await_args.kwargs
        assert [m for m in request["messages"] if m["role"] == "tool"] == delivered
        assert request["tools"] == tools.get_definitions()
        assert all(path.read_text(encoding="utf-8") == "record, " * 10_000 for path in paths)


async def test_reported_usage_authority_floor_and_fallback_estimation(monkeypatch):
    def _make_state(
        initial_messages: list[dict],
        *,
        usage: LLMUsage | None,
        measured_messages: list[dict],
        consolidate=None,
    ) -> tuple[MagicMock, MagicMock, AgentRunSpec, ModelRequestState]:
        provider = MagicMock(spec=LLMProvider)
        tools = _empty_tools()
        spec = make_run_spec(
            provider,
            initial_messages=initial_messages,
            tools=tools,
            model="local-model",
            context_window_tokens=1_624,
            max_tokens=100,
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        )
        compaction = (
            ContextCompactionState.from_messages(spec.initial_messages, consolidate, None)
            if consolidate is not None
            else _compaction_state(spec)
        )
        state = ModelRequestState(
            config=_governance_config(provider, tools, spec),
            conversation=ProviderConversationStateController(
                provider=provider, model=spec.runtime.model, messages=spec.initial_messages,
            ),
            compaction=compaction,
            usage=usage,
            messages=measured_messages,
            tool_definitions=[],
        )
        return provider, tools, spec, state

    # 1. Matching reported provider usage is authoritative and skips local estimation.
    for input_tokens, expected_pressure in ((500, True), (100, False)):
        with monkeypatch.context() as mp:
            initial = [{"role": "user", "content": "hello"}]
            _provider, tools, spec, state = _make_state(
                initial,
                usage=LLMUsage.reported(input_tokens=input_tokens, output_tokens=10),
                measured_messages=initial,
            )
            mp.setattr(
                "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
                lambda *_args, **_kwargs: (_ for _ in ()).throw(
                    AssertionError("matching provider usage must be authoritative")
                ),
            )
            governor = ContextGovernor()
            if expected_pressure:
                with pytest.raises(ContextWindowExceededError):
                    await governor.prepare_request(
                        state, spec.initial_messages, tool_definitions=tools.get_definitions(),
                    )
            else:
                messages, _context = await governor.prepare_request(
                    state, spec.initial_messages, tool_definitions=tools.get_definitions(),
                )
                assert messages == spec.initial_messages

    # 2. Changed messages fall back to local estimation after reported usage.
    with monkeypatch.context() as mp:
        _provider, tools, spec, state = _make_state(
            [{"role": "user", "content": "new tool output"}],
            usage=LLMUsage.reported(input_tokens=900, output_tokens=10),
            measured_messages=[{"role": "user", "content": "previous request"}],
        )
        estimate = MagicMock(return_value=(600, "test-counter"))
        mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
        with pytest.raises(ContextWindowExceededError):
            await ContextGovernor().prepare_request(
                state, spec.initial_messages, tool_definitions=tools.get_definitions(),
            )
        estimate.assert_called_once()

    # 3. Reported usage floor triggers pressure on appended messages despite a low local estimate.
    with monkeypatch.context() as mp:
        initial = [{"role": "user", "content": "previous request"}]
        _provider, tools, spec, state = _make_state(
            initial,
            usage=LLMUsage.reported(input_tokens=900, output_tokens=10),
            measured_messages=initial,
        )
        estimate = MagicMock(return_value=(100, "test-counter"))
        mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
        with pytest.raises(ContextWindowExceededError) as exc_info:
            await ContextGovernor().prepare_request(
                state,
                [*spec.initial_messages, {"role": "assistant", "content": "appended response"}],
                tool_definitions=tools.get_definitions(),
            )
        estimate.assert_called_once()
        assert exc_info.value.estimated_tokens == 900
        assert exc_info.value.source == "prior provider usage plus pending messages"

    # 4. Reported usage floor stays idle when below budget.
    with monkeypatch.context() as mp:
        initial = [{"role": "user", "content": "previous request"}]
        _provider, tools, spec, state = _make_state(
            initial,
            usage=LLMUsage.reported(input_tokens=200, output_tokens=10),
            measured_messages=initial,
        )
        estimate = MagicMock(return_value=(100, "test-counter"))
        mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
        messages, _context = await ContextGovernor().prepare_request(
            state,
            [*spec.initial_messages, {"role": "assistant", "content": "appended response"}],
            tool_definitions=tools.get_definitions(),
        )
        estimate.assert_called_once()
        assert messages == [
            {"role": "user", "content": "previous request"},
            {"role": "assistant", "content": "appended response"},
        ]

    # A lower count reported for the previous request cannot establish that the
    # next request fits. The appended reply pushes the local count over budget.
    initial = [{"role": "user", "content": "x" * 4_800}]
    _, _, _, state = _make_state(
        initial, usage=LLMUsage.reported(input_tokens=3_200, output_tokens=100),
        measured_messages=initial,
    )
    state.config.context_window_tokens = 6_000
    with pytest.raises(ContextWindowExceededError):
        await ContextGovernor().prepare_request(
            state, [*initial, {"role": "assistant", "content": "a" * 100}], tool_definitions=[],
        )

    # 5. Estimated (non-reported) usage does not enforce a reported floor.
    with monkeypatch.context() as mp:
        initial = [{"role": "user", "content": "previous request"}]
        consolidate = AsyncMock(return_value="checkpoint")
        _provider, tools, spec, state = _make_state(
            initial,
            usage=LLMUsage.estimated(input_tokens=900, output_tokens=10),
            measured_messages=initial,
            consolidate=consolidate,
        )
        estimate = MagicMock(return_value=(100, "test-counter"))
        mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
        messages, _context = await ContextGovernor().prepare_request(
            state,
            [*spec.initial_messages, {"role": "assistant", "content": "appended response"}],
            tool_definitions=tools.get_definitions(),
        )
        estimate.assert_called_once()
        consolidate.assert_not_awaited()
        assert messages == [
            {"role": "user", "content": "previous request"},
            {"role": "assistant", "content": "appended response"},
        ]

    # 6. Rewritten request does not inherit the prior reported usage floor.
    with monkeypatch.context() as mp:
        _provider, tools, spec, state = _make_state(
            [{"role": "user", "content": "rewritten request"}],
            usage=LLMUsage.reported(input_tokens=900, output_tokens=10),
            measured_messages=[{"role": "user", "content": "previous request"}],
        )
        estimate = MagicMock(return_value=(100, "test-counter"))
        mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
        messages, _context = await ContextGovernor().prepare_request(
            state, spec.initial_messages, tool_definitions=tools.get_definitions(),
        )
        estimate.assert_called_once()
        assert messages == [{"role": "user", "content": "rewritten request"}]


def test_request_pressure_prefix_and_resumed_context_estimation(monkeypatch):
    # 1. _request_extends_measured handles exact, truncated, extended, and rewritten histories.
    prefix_cases = (
        (
            [{"role": "user", "content": "question"}],
            [{"role": "user", "content": "question"}],
            True,
        ),
        (
            [
                {"role": "user", "content": "question"},
                {"role": "assistant", "content": "answer"},
            ],
            [{"role": "user", "content": "question"}],
            False,
        ),
        (
            [{"role": "user", "content": "question"}],
            [
                {"role": "user", "content": "question"},
                {"role": "assistant", "content": "answer"},
            ],
            True,
        ),
        (
            [
                {"role": "user", "content": "question"},
                {"role": "assistant", "content": "answer"},
            ],
            [
                {"role": "user", "content": "question"},
                {"role": "assistant", "content": "rewritten answer"},
            ],
            False,
        ),
    )
    for measured, current, expected in prefix_cases:
        assert _request_extends_measured(measured, current) is expected

    # 2. Missing usage falls back to pure local token estimation.
    for estimated_tokens, expected_pressure in ((100, None), (900, (900, "test-counter"))):
        with monkeypatch.context() as mp:
            provider = MagicMock(spec=LLMProvider)
            tools = _empty_tools()
            spec = make_run_spec(
                provider,
                initial_messages=[{"role": "user", "content": "hello"}],
                tools=tools,
                model="local-model",
                context_window_tokens=1_624,
                max_tokens=100,
                max_iterations=1,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            )
            estimate = MagicMock(return_value=(estimated_tokens, "test-counter"))
            mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)

            measured, pressure = ContextGovernor().request_pressure(
                _governance_config(provider, tools, spec),
                spec.initial_messages,
                None,
                usage_matches_messages=False,
                usage_prefixes_messages=True,
                tool_definitions=tools.get_definitions(),
            )
            assert measured == estimated_tokens
            assert pressure == expected_pressure
            estimate.assert_called_once()

    # 3. Resumed provider context tokens are authoritative and skip full-transcript estimation.
    with monkeypatch.context() as mp:
        provider = MagicMock(spec=LLMProvider)
        tools = _empty_tools()
        spec = make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "pending delta"}],
            tools=tools,
            model="local-model",
            context_window_tokens=1_624,
            max_tokens=100,
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        )
        mp.setattr(
            "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(
                AssertionError("resumed provider context must be authoritative")
            ),
        )
        measured, pressure = ContextGovernor().request_pressure(
            _governance_config(provider, tools, spec),
            spec.initial_messages,
            LLMUsage.reported(input_tokens=900, output_tokens=10),
            usage_matches_messages=False,
            usage_prefixes_messages=False,
            tool_definitions=tools.get_definitions(),
            request_context_tokens=100,
        )
        assert measured == 100
        assert pressure is None


@pytest.mark.parametrize(("limit", "expected"), [(100, 100), ("auto", 7068)])
async def test_runner_does_not_compact_primary_request_from_fallback_usage(monkeypatch, limit, expected):
    primary = MagicMock(spec=LLMProvider)
    primary._image_input_error.return_value = None
    primary.provider_name = "primary"
    primary.supports_images = True
    primary.generation = GenerationSettings(max_tokens=100)
    primary.supports_native_compaction.return_value = False
    primary.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="unavailable", finish_reason="error", error_status_code=503),
        LLMResponse(content="done", usage=LLMUsage.reported(input_tokens=100, output_tokens=10)),
    ])
    fallback = MagicMock(spec=LLMProvider)
    fallback.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content=None,
        tool_calls=[ToolCallRequest(id="call-1", name="inspect", arguments={})],
        finish_reason="tool_calls",
        usage=LLMUsage.reported(input_tokens=600, output_tokens=10),
    ))
    provider = FallbackProvider(
        primary=primary,
        fallback_presets=[ModelPresetConfig(model="backup", max_tokens=limit, context_window_tokens=8192)],
        provider_factory=lambda _preset: fallback,
    )
    tools = MagicMock()
    tools.get_definitions.return_value = [{
        "type": "function",
        "function": {
            "name": "inspect",
            "description": "Inspect the project.",
            "parameters": {"type": "object", "properties": {}},
        },
    }]
    tools.execute = AsyncMock(return_value="inspection complete")
    consolidate = AsyncMock(return_value=None)
    monkeypatch.setattr(
        "nanobot.agent.context_governance.estimate_prompt_tokens_chain",
        lambda *_args, **_kwargs: (100, "test-counter"),
    )

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "inspect the project"}],
        tools=tools,
        model="primary",
        context_window_tokens=1_624,
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        consolidate_history=consolidate,
    ))

    assert result.final_content == "done"
    assert result.tools_used == ["inspect"]
    consolidate.assert_not_awaited()
    assert fallback.chat_stream_with_retry.await_args.kwargs["max_tokens"] == expected
    assert [usage.input_tokens for usage in result.round_usages] == [600, 100]
    assert result.usage is not None
    assert result.usage.input_tokens == 700


async def test_tool_result_backfill_and_orphan_cleanup(tmp_path):
    # 1. backfill_missing_tool_results inserts BACKFILL_CONTENT for unmatched calls and no-ops when complete.
    incomplete = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_a", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
                {"id": "call_b", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "call_a", "name": "exec", "content": "ok"},
    ]
    repaired = ContextGovernor.backfill_missing_tool_results(incomplete)
    tool_msgs = [m for m in repaired if m.get("role") == "tool"]
    assert len(tool_msgs) == 2
    backfilled = [m for m in tool_msgs if m.get("tool_call_id") == "call_b"]
    assert len(backfilled) == 1
    assert backfilled[0]["content"] == BACKFILL_CONTENT
    assert backfilled[0]["name"] == "read_file"

    complete = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_x", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "call_x", "name": "exec", "content": "done"},
        {"role": "assistant", "content": "all good"},
    ]
    assert ContextGovernor.backfill_missing_tool_results(complete) is complete

    # 2. drop_orphan_tool_results removes unmatched tool messages directly and before model requests.
    with_orphan = [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "old user"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_ok", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "call_ok", "name": "read_file", "content": "ok"},
        {"role": "tool", "tool_call_id": "call_orphan", "name": "exec", "content": "stale"},
        {"role": "assistant", "content": "after tool"},
    ]
    assert ContextGovernor.drop_orphan_tool_results(with_orphan) == [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "old user"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_ok", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "call_ok", "name": "read_file", "content": "ok"},
        {"role": "assistant", "content": "after tool"},
    ]

    provider = MagicMock()
    captured_messages: list[dict] = []

    async def capture_request(*, messages, **kwargs):
        captured_messages[:] = messages
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = capture_request
    orphan_result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[
            {"role": "system", "content": "system"},
            {"role": "user", "content": "old user"},
            {"role": "tool", "tool_call_id": "call_orphan", "name": "exec", "content": "stale"},
            {"role": "assistant", "content": "after orphan"},
            {"role": "user", "content": "new prompt"},
        ],
        tools=_empty_tools(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert all(
        message.get("tool_call_id") != "call_orphan"
        for message in captured_messages
        if message.get("role") == "tool"
    )
    assert orphan_result.messages[2]["tool_call_id"] == "call_orphan"
    assert orphan_result.final_content == "done"

    # 3. Runner backfill only mutates model context and not returned messages.
    captured_messages.clear()
    backfill_result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[
            {"role": "system", "content": "system"},
            {"role": "user", "content": "old user"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_missing",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": "{}"},
                    }
                ],
            },
            {"role": "assistant", "content": "old tail"},
            {"role": "user", "content": "new prompt"},
        ],
        tools=_empty_tools(),
        model="test-model",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    synthetic = [
        message
        for message in captured_messages
        if message.get("role") == "tool" and message.get("tool_call_id") == "call_missing"
    ]
    assert len(synthetic) == 1
    assert synthetic[0]["content"] == BACKFILL_CONTENT
    assert [
        {
            key: value
            for key, value in message.items()
            if key in {"role", "content", "tool_call_id", "name", "tool_calls"}
        }
        for message in backfill_result.messages
    ] == [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "old user"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_missing",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": "{}"},
                }
            ],
        },
        {"role": "assistant", "content": "old tail"},
        {"role": "user", "content": "new prompt"},
        {"role": "assistant", "content": "done"},
    ]

    # 4. Backfill repairs model context without shifting the AgentLoop save_turn boundary.
    loop_dir = tmp_path / "save_boundary"
    loop_dir.mkdir()
    loop_provider = MagicMock()
    loop_provider.get_default_model.return_value = "test-model"
    loop_provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="new answer", tool_calls=[], usage=None)
    )
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=loop_provider,
        workspace=loop_dir,
        model="test-model",
    )
    loop.tools.get_definitions = MagicMock(return_value=[])
    session = loop.sessions.get_or_create("cli:test")
    session.messages = [
        {"role": "user", "content": "old user", "timestamp": "2026-01-01T00:00:00"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_missing",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": "{}"},
                }
            ],
            "timestamp": "2026-01-01T00:00:01",
        },
        {"role": "assistant", "content": "old tail", "timestamp": "2026-01-01T00:00:02"},
    ]
    loop.sessions.save(session)

    reply = await loop._process_message(
        InboundMessage(channel="cli", sender_id="user", chat_id="test", content="new prompt")
    )
    assert reply is not None
    assert reply.content == "new answer"

    request_messages = loop_provider.chat_stream_with_retry.await_args.kwargs["messages"]
    synthetic_req = [
        message
        for message in request_messages
        if message.get("role") == "tool" and message.get("tool_call_id") == "call_missing"
    ]
    assert len(synthetic_req) == 1
    assert synthetic_req[0]["content"] == BACKFILL_CONTENT

    session_after = loop.sessions.get_or_create("cli:test")
    assert [
        {
            key: value
            for key, value in message.items()
            if key in {"role", "content", "tool_call_id", "name", "tool_calls"}
        }
        for message in map(public_history_message, session_after.messages)
    ] == [
        {"role": "user", "content": "old user"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_missing",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": "{}"},
                }
            ],
        },
        {"role": "assistant", "content": "old tail"},
        {"role": "user", "content": "new prompt"},
        {"role": "assistant", "content": "new answer"},
    ]


# Malformed tool_call name guard (missing/non-string name wedges the session
# upstream: messages.content.N.tool_use.name: Input should be a valid string)


def test_malformed_tool_call_response_and_history_sanitization():
    # 1. _drop_malformed_tool_calls trims bad calls, clears provider_state, and keeps valid ones.
    candidate_state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="gpt-5.6",
        version=1,
        payload={"items": [{"type": "function_call", "name": None}]},
    )
    partial_response = LLMResponse(
        content=None,
        tool_calls=[
            ToolCallRequest(id="1", name=None, arguments={}),
            ToolCallRequest(id="2", name="", arguments={}),
            ToolCallRequest(id="3", name={"unexpected": "object"}, arguments={}),
            ToolCallRequest(id="4", name="read_file", arguments={}),
        ],
        finish_reason="tool_calls",
        provider_state=candidate_state,
    )
    dropped, all_dropped, orig = AgentRunner._drop_malformed_tool_calls(partial_response)
    assert [tc.name for tc in partial_response.tool_calls] == ["read_file"]
    assert partial_response.provider_state is None
    assert partial_response.finish_reason == "tool_calls"
    assert partial_response.should_execute_tools is True
    assert (dropped, all_dropped, orig) == (3, False, "tool_calls")

    # 2. All-malformed tool calls disable tool execution and rewrite finish_reason to stop.
    all_bad_response = LLMResponse(
        content="some text",
        tool_calls=[ToolCallRequest(id="1", name=None, arguments={})],
        finish_reason="tool_calls",
    )
    dropped, all_dropped, orig = AgentRunner._drop_malformed_tool_calls(all_bad_response)
    assert all_bad_response.tool_calls == []
    assert all_bad_response.finish_reason == "stop"
    assert all_bad_response.should_execute_tools is False
    assert (dropped, all_dropped, orig) == (1, True, "tool_calls")

    # 3. Clean response with no tool calls returns (0, False, finish_reason).
    no_calls_response = LLMResponse(content="hi", finish_reason="stop")
    assert AgentRunner._drop_malformed_tool_calls(no_calls_response) == (0, False, "stop")

    # 4. strip_malformed_tool_calls copies and retains valid calls without mutating input.
    mixed_history = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "bad", "type": "function", "function": {"name": None, "arguments": "{}"}},
                {"id": "ok", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "ok", "name": "exec", "content": "done"},
    ]
    stripped_mixed = ContextGovernor.strip_malformed_tool_calls(mixed_history)
    assert stripped_mixed is not mixed_history
    assert len(mixed_history[1]["tool_calls"]) == 2
    assert [tc["function"]["name"] for tc in stripped_mixed[1]["tool_calls"]] == ["exec"]

    # 5. Assistant turn with only malformed calls is removed so orphan cleanup heals the session.
    only_bad_history = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "bad", "type": "function", "function": {"name": None, "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "bad", "name": "", "content": "r"},
    ]
    stripped_bad = ContextGovernor.strip_malformed_tool_calls(only_bad_history)
    assert [m["role"] for m in stripped_bad] == ["user", "tool"]
    healed = ContextGovernor.drop_orphan_tool_results(stripped_bad)
    assert [m["role"] for m in healed] == ["user"]

    # 6. Clean history returns the original list object unchanged.
    clean_history = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "ok", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "ok", "name": "exec", "content": "done"},
    ]
    assert ContextGovernor.strip_malformed_tool_calls(clean_history) is clean_history


def test_strip_placeholder_assistant_messages():
    # 1. Removes placeholder-only omitted assistant messages while preserving real responses.
    with_placeholders = [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "real response"},
        {"role": "user", "content": "ok"},
        {"role": "assistant", "content": "[Previous assistant message omitted.]"},
        {"role": "user", "content": "?"},
        {"role": "assistant", "content": "[Previous assistant message omitted.]"},
        {"role": "user", "content": "hello"},
    ]
    cleaned = ContextGovernor.strip_placeholder_assistant_messages(with_placeholders)
    assert [m["role"] for m in cleaned] == ["user", "assistant", "user", "user", "user"]
    assert cleaned[1]["content"] == "real response"

    # 2. No-op when history has no placeholder messages.
    clean = [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "hello back"},
    ]
    assert ContextGovernor.strip_placeholder_assistant_messages(clean) is clean

    # 3. Preserves assistant messages carrying tool_calls even if content is the placeholder text.
    with_tools = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "[Previous assistant message omitted.]",
            "tool_calls": [
                {"id": "1", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "1", "name": "exec", "content": "done"},
    ]
    assert ContextGovernor.strip_placeholder_assistant_messages(with_tools) is with_tools
