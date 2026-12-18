import asyncio
import json
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context_governance import (
    ContextCompactionState,
    ContextGovernanceConfig,
    ContextGovernor,
    ModelRequestState,
)
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ModelPresetConfig
from nanobot.providers.base import (
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderCallContext,
    RetryBudget,
    ToolCallRequest,
)
from nanobot.providers.compaction import ProviderStateCommitError
from nanobot.providers.conversation_state import ProviderConversationStateController
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.providers.openai_codex_provider import OpenAICodexProvider, _CodexHTTPError
from nanobot.providers.openai_responses import build_responses_state
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import (
    RUNTIME_CHECKPOINT_KEY,
    restore_runtime_checkpoint,
    runtime_checkpoint_is_well_formed,
)


def _request_state(provider, *, prior_tokens=180_000, repetitions=12_000, checkpoint_callback=None):
    model = "openai-codex/gpt-5.6-sol"
    accepted = [
        {"role": "system", "content": "Continue the coding task."},
        {"role": "user", "content": "Inspect the source."},
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": "read-1", "type": "function",
            "function": {"name": "read_file", "arguments": '{"path":"source.py"}'},
        }]},
    ]
    saved = build_responses_state(
        provider=OpenAICodexProvider._responses_state_provider(), model="gpt-5.6-sol",
        input_items=[{"role": "user", "content": "Inspect the source."}],
        output_items=[
            {"type": "reasoning", "encrypted_content": "prior opaque state"},
            {"type": "function_call", "call_id": "read-1", "name": "read_file",
             "arguments": '{"path":"source.py"}'},
        ],
        usage=LLMUsage.reported(input_tokens=prior_tokens, output_tokens=10),
    )
    # The default delta pressures prior state but fits after compaction.
    delta = {"role": "tool", "name": "read_file", "tool_call_id": "read-1",
             "content": "source_line\n" * repetitions}
    raw = [*deepcopy(accepted), delta]
    consolidate = AsyncMock(return_value="Implement the recorded fix.")
    compaction = ContextCompactionState.from_messages(accepted, consolidate, None)
    compaction.raw_messages = raw
    config = ContextGovernanceConfig(
        provider=provider, model=model, tools=ToolRegistry(), workspace=None,
        session_key="pressure-test", max_tool_result_chars=16_000,
        context_window_tokens=200_000, max_tokens=8192,
    )
    state = ModelRequestState(
        config=config, compaction=compaction,
        conversation=ProviderConversationStateController(
            provider=provider, model=model, messages=accepted, state=saved,
            checkpoint_callback=checkpoint_callback,
        ),
    )
    return state, raw, consolidate


def _reset_transport(transport):
    bodies, behavior = transport
    bodies.clear()
    behavior.clear()
    behavior.update({"errors": [], "generation_errors": [], "compacted_content": "compacted state"})
    return bodies, behavior


@pytest.fixture
def transport(monkeypatch):
    bodies = []
    behavior = {"errors": [], "generation_errors": [], "compacted_content": "compacted state"}
    monkeypatch.setattr(
        "nanobot.providers.openai_codex_provider.get_codex_token",
        lambda **_kwargs: SimpleNamespace(account_id="acct", access="token"),
    )

    monkeypatch.setattr(
        "nanobot.providers.openai_responses.backend.ResponsesBackend.websocket_request",
        AsyncMock(return_value=None),
    )

    async def request(_url, _headers, body, **_kwargs):
        bodies.append(deepcopy(body))
        calls = {i["call_id"] for i in body["input"] if i.get("type") == "function_call"}
        outputs = {i["call_id"] for i in body["input"] if i.get("type") == "function_call_output"}
        if calls != outputs:
            raise _CodexHTTPError(
                "Function calls and outputs must be paired", status_code=400,
            )
        if body["input"][-1].get("type") == "compaction_trigger":
            if behavior["errors"]:
                raise behavior["errors"].pop(0)
            output = [{"type": "compaction", "encrypted_content": behavior["compacted_content"]}]
        else:
            if behavior["generation_errors"]:
                error = behavior["generation_errors"].pop(0)
                if isinstance(error, LLMResponse):
                    return error
                raise error
            tool_call = behavior.pop("tool_call", None)
            if tool_call is not None:
                return LLMResponse(
                    content=None, tool_calls=[tool_call], finish_reason="tool_calls",
                    provider_state=build_responses_state(
                        provider=OpenAICodexProvider._responses_state_provider(), model="gpt-5.6-sol",
                        input_items=body["input"], output_items=[{
                            "type": "function_call", "call_id": tool_call.id,
                            "name": tool_call.name, "arguments": json.dumps(tool_call.arguments),
                        }],
                        usage=LLMUsage.reported(input_tokens=180_000, output_tokens=10),
                    ),
                )
            if behavior.get("on_generation") is not None:
                await behavior["on_generation"]()
            output = [{"role": "assistant", "content": "done"}]
        return LLMResponse(
            content="done",
            provider_state=build_responses_state(
                provider=OpenAICodexProvider._responses_state_provider(), model="gpt-5.6-sol",
                input_items=body["input"], output_items=output,
                usage=LLMUsage.reported(input_tokens=100, output_tokens=10),
            ),
        )

    monkeypatch.setattr("nanobot.providers.openai_codex_provider._request_codex", request)
    return bodies, behavior


async def test_pressure_compaction_normal_and_parallel_call_paths(transport):
    # Pressured resumable state compacts before sending tool results (direct & wrapped).
    for prior_tokens, wrapped in [(160_000, False), (180_000, True)]:
        bodies, _ = _reset_transport(transport)
        leaf = OpenAICodexProvider()
        provider = FallbackProvider(
            primary=leaf, fallback_presets=[], provider_factory=lambda _preset: leaf,
        ) if wrapped else leaf
        state, raw, consolidate = _request_state(provider, prior_tokens=prior_tokens)
        before = deepcopy(raw)

        prepared, context = await ContextGovernor().prepare_request(
            state, raw, tool_definitions=[], transcript=raw,
        )
        consolidate.assert_not_awaited()
        assert context.compaction_input_budget == 190_784
        assert context.conversation_state is not None
        response = await provider.chat_with_context(
            messages=prepared, model=state.config.model, max_tokens=8192, provider_context=context,
        )

        before[-1]["_meta"] = {"provider_state_boundary": True}
        assert raw == before
        assert response.content == "done"
        assert response.provider_compaction_applied is True
        assert response.provider_compaction_scope == "prior_context"
        assert len(bodies) == 2
        assert bodies[0]["input"][-1] == {"type": "compaction_trigger"}
        assert any(item.get("encrypted_content") == "prior opaque state" for item in bodies[0]["input"])
        assert not any(item.get("type") == "function_call_output" for item in bodies[0]["input"])
        pending = [item for item in bodies[1]["input"] if item.get("type") == "function_call_output"]
        assert len(pending) == 1
        assert pending[0]["call_id"] == "read-1"
        assert pending[0]["output"] == raw[-1]["content"]
        assert [i.get("type") for i in bodies[1]["input"][-3:]] == [
            "compaction", "function_call", "function_call_output",
        ]
        assert not any(item.get("type") == "reasoning" for item in bodies[1]["input"])

    # Unpressured request preserves normal provider behavior.
    bodies, _ = _reset_transport(transport)
    provider = OpenAICodexProvider()
    state, raw, consolidate = _request_state(provider, prior_tokens=160_000, repetitions=10)
    prepared, context = await ContextGovernor().prepare_request(
        state, raw, tool_definitions=[], transcript=raw,
    )
    assert context.compaction_input_budget is None
    response = await provider.chat(
        prepared, max_tokens=8192, provider_context=context,
    )
    assert response.content == "done"
    consolidate.assert_not_awaited()
    assert len(bodies) == 1

    # Compaction preserves parallel calls with reordered pending outputs.
    bodies, _ = _reset_transport(transport)
    provider = OpenAICodexProvider()
    completed_exchange = [
        {"type": "function_call", "call_id": "completed", "name": "read_file", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "completed", "output": "old source"},
    ]
    pending_calls = [
        {"type": "function_call", "call_id": call_id, "name": "read_file", "arguments": "{}"}
        for call_id in ("read-a", "read-b")
    ]
    saved = build_responses_state(
        provider=provider._responses_state_provider(), model="gpt-5.6-sol",
        input_items=[{"role": "user", "content": "read files"}, *completed_exchange],
        output_items=[{"type": "reasoning", "encrypted_content": "opaque"}, *pending_calls],
        usage=LLMUsage.reported(input_tokens=180_000, output_tokens=10),
    ).with_pending_messages([
        {"role": "tool", "tool_call_id": "read-b", "content": "source B"},
        {"role": "tool", "tool_call_id": "read-a", "content": "source A"},
    ])
    response = await provider.chat(
        [{"role": "user", "content": "read files"}], max_tokens=8192,
        provider_context=ProviderCallContext(
            conversation_state=saved, context_window_tokens=200_000,
            compaction_input_budget=190_784,
        ),
    )
    assert response.content == "done"
    compact, generation = bodies
    assert [i for i in compact["input"] if i.get("call_id")] == completed_exchange
    assert [i for i in generation["input"] if i.get("type") == "function_call"] == pending_calls
    assert [i for i in generation["input"] if i.get("type") == "function_call_output"] == [
        {"type": "function_call_output", "call_id": "read-b", "output": "source B"},
        {"type": "function_call_output", "call_id": "read-a", "output": "source A"},
    ]


@pytest.mark.parametrize("required", [False, True])
async def test_compaction_exhausts_shared_budget_before_sending_tool_output(transport, monkeypatch, required):
    bodies, behavior = transport
    provider = OpenAICodexProvider()
    monkeypatch.setattr(provider, "_sleep_with_heartbeat", AsyncMock())
    state, raw, _ = _request_state(provider, repetitions=12_000 if required else 1)
    prepared, context = await ContextGovernor().prepare_request(
        state, raw, tool_definitions=[], transcript=raw,
    )
    assert (context.compaction_input_budget is not None) is required
    behavior["errors"] = [httpx.ReadTimeout("stalled")] * 2
    budget = RetryBudget(remaining=1)
    result = await provider.chat_stream_with_retry(
        prepared, model=state.config.model, max_tokens=8192, provider_context=context, retry_mode=budget,
    )
    assert budget.remaining == 0
    assert bodies[0]["input"] == bodies[1]["input"]
    assert bodies[0]["input"][-1] == {"type": "compaction_trigger"}
    assert not any(item.get("type") == "function_call_output" for item in bodies[0]["input"])
    if required:
        assert result.finish_reason == "error" and len(bodies) == 2
        assert result.preserve_provider_state_on_error
    else:
        assert result.content == "done" and len(bodies) == 3
        assert not result.provider_compaction_applied
        assert bodies[2]["input"][-1] == {
            "type": "function_call_output", "call_id": "read-1", "output": raw[-1]["content"],
        }


async def test_compaction_survives_generation_retries_and_terminal_error(transport, monkeypatch):
    # Generation retry (non-stream and stream) reuses accepted compaction.
    for stream in (False, True):
        bodies, behavior = _reset_transport(transport)
        provider = OpenAICodexProvider()
        state, raw, _ = _request_state(provider)
        prepared, context = await ContextGovernor().prepare_request(
            state, raw, tool_definitions=[], transcript=raw,
        )
        behavior["generation_errors"] = [httpx.ConnectError("synthetic generation failure")]
        with monkeypatch.context() as mp:
            mp.setattr(provider, "_sleep_with_heartbeat", AsyncMock())
            call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
            response = await call(
                prepared, model=state.config.model, max_tokens=8192, provider_context=context,
            )

        assert response.content == "done"
        assert response.provider_compaction_applied is True
        assert [body["input"][-1].get("type") for body in bodies] == [
            "compaction_trigger", "function_call_output", "function_call_output",
        ]
        assert bodies[1]["input"] == bodies[2]["input"]
        assert [item for item in bodies[2]["input"] if item.get("type") == "function_call_output"] == [
            {"type": "function_call_output", "call_id": "read-1", "output": raw[-1]["content"]},
        ]
        await provider.aclose()

    # Accepted compaction survives terminal generation response.
    bodies, behavior = _reset_transport(transport)
    provider = OpenAICodexProvider()
    state, raw, _ = _request_state(provider)
    prepared, context = await ContextGovernor().prepare_request(
        state, raw, tool_definitions=[], transcript=raw,
    )
    behavior["generation_errors"] = [LLMResponse(
        content="synthetic response.failed", finish_reason="error", error_should_retry=False,
    )]
    response = await provider.chat_with_retry(prepared, max_tokens=8192, provider_context=context)
    assert response.finish_reason == "error"
    state.conversation.observe_response(response, raw)
    prepared, context = await ContextGovernor().prepare_request(
        state, raw, tool_definitions=[], transcript=raw,
    )
    assert context.compaction_input_budget is None
    response = await provider.chat_with_retry(prepared, max_tokens=8192, provider_context=context)
    assert response.content == "done"
    assert bodies[1]["input"] == bodies[2]["input"]
    assert len(bodies) == 3
    await provider.aclose()

    # Persistent fallback retries reuse accepted compaction.
    bodies, behavior = _reset_transport(transport)
    primary = OpenAICodexProvider()
    provider = FallbackProvider(
        primary=primary,
        fallback_presets=[ModelPresetConfig(
            model=primary.default_model, provider="openai_codex",
            context_window_tokens=200_000, max_tokens=8192,
        )],
        provider_factory=lambda _preset: OpenAICodexProvider(),
    )
    state, raw, _ = _request_state(provider)
    prepared, context = await ContextGovernor().prepare_request(
        state, raw, tool_definitions=[], transcript=raw,
    )
    attempts = 1 + len(LLMProvider._CHAT_RETRY_DELAYS)
    behavior["generation_errors"] = [httpx.ConnectError("synthetic failure")] * (attempts * 2)
    with monkeypatch.context() as mp:
        mp.setattr(LLMProvider, "_sleep_with_heartbeat", AsyncMock())
        response = await provider.chat_with_retry(
            prepared, model=state.config.model, max_tokens=8192,
            provider_context=context, retry_mode="persistent",
        )
    assert response.content == "done"
    assert response.provider_compaction_applied is True
    assert len(bodies) == 2 + attempts * 2
    assert bodies[0]["input"][-1] == {"type": "compaction_trigger"}
    assert all(body["input"] == bodies[1]["input"] for body in bodies[2:])
    await provider.aclose()


async def test_compaction_fallbacks_failures_and_budget_overflow(transport, monkeypatch):
    # Without pre-request compaction, pressure falls back to local summary.
    for mode in ("disabled", "inline_only", "incompatible_state"):
        with monkeypatch.context() as mp:
            provider = OpenAICodexProvider()
            if mode == "disabled":
                provider._responses.native_compaction_available = False
            elif mode == "inline_only":
                mp.setattr(provider, "supports_pre_request_compaction", lambda _model: False)
            else:
                mp.setattr(provider, "can_resume_conversation_state", lambda *_args: False)
            state, raw, consolidate = _request_state(
                provider, repetitions=70_000 if mode == "incompatible_state" else 15_000,
            )
            if mode == "incompatible_state":
                state.compaction.accepted_messages = deepcopy(raw)
                state.compaction.raw_accepted_boundary = len(raw)
            _, context = await ContextGovernor().prepare_request(
                state, raw, tool_definitions=[], transcript=raw,
            )
            consolidate.assert_awaited_once()
            assert context.conversation_state is None
            assert context.compaction_input_budget is None

    # Failed required compaction does not send oversized generation.
    for error in (
        _CodexHTTPError("unsupported", status_code=400, compaction_unsupported=True),
        httpx.ReadTimeout("compaction timed out"),
    ):
        bodies, behavior = _reset_transport(transport)
        provider = OpenAICodexProvider()
        state, raw, consolidate = _request_state(provider)
        prepared, context = await ContextGovernor().prepare_request(
            state, raw, tool_definitions=[], transcript=raw,
        )
        behavior["errors"] = [error]
        response = await provider.chat(prepared, max_tokens=8192, provider_context=context)
        assert response.finish_reason == "error"
        assert len(bodies) == 1
        consolidate.assert_not_awaited()
        state.conversation.observe_response(response, raw)
        assert context.conversation_state is not None
        assert state.conversation.checkpoint(raw) == context.conversation_state
        if isinstance(error, httpx.ReadTimeout):
            assert response.error_should_retry is True
            assert provider.supports_pre_request_compaction() is True
        else:
            assert provider.supports_pre_request_compaction() is False
            await ContextGovernor().prepare_request(state, raw, tool_definitions=[], transcript=raw)
            consolidate.assert_awaited_once()

    # Compaction that still exceeds budget stops before generation.
    for oversized in ("delta", "compaction"):
        bodies, behavior = _reset_transport(transport)
        provider = OpenAICodexProvider()
        state, raw, consolidate = _request_state(
            provider, repetitions=70_000 if oversized == "delta" else 15_000,
        )
        if oversized == "compaction":
            behavior["compacted_content"] = "compacted content " * 100_000
        prepared, context = await ContextGovernor().prepare_request(
            state, raw, tool_definitions=[], transcript=raw,
        )
        response = await provider.chat(prepared, max_tokens=8192, provider_context=context)
        assert response.finish_reason == "error"
        assert response.error_kind == "context_window_exceeded"
        assert response.error_should_retry is False
        state.conversation.observe_response(response, raw)
        assert context.conversation_state is not None
        saved = state.conversation.checkpoint(raw)
        assert saved.pending_messages == context.conversation_state.pending_messages
        assert any(item.get("type") == "compaction" for item in saved.payload["items"])
        assert "after native compaction" in response.content
        assert len(bodies) == 1
        consolidate.assert_not_awaited()


async def test_fallback_policies_and_checkpoint_commit_failures(transport, tmp_path, monkeypatch):
    # Fallback cannot discard required compaction across modes and failure stages.
    for failure_stage in ("compaction", "generation"):
        for mode in ("incompatible_state", "compaction_unavailable", "compatible", "smaller_window"):
            bodies, behavior = _reset_transport(transport)
            primary = OpenAICodexProvider()
            model = (
                "openai-codex/gpt-6-astra" if mode == "incompatible_state" else primary.default_model
            )
            fallback = OpenAICodexProvider(default_model=model)
            fallback._responses.native_compaction_available = mode != "compaction_unavailable"
            fallback.chat_with_context = AsyncMock(wraps=fallback.chat_with_context)
            fallback_window = 32_768 if mode == "smaller_window" else 200_000
            provider = FallbackProvider(
                primary=primary,
                fallback_presets=[ModelPresetConfig(
                    model=model, provider="openai_codex",
                    context_window_tokens=fallback_window, max_tokens=8192,
                )],
                provider_factory=lambda _preset, _fb=fallback: _fb,
            )
            state, raw, consolidate = _request_state(provider)
            prepared, context = await ContextGovernor().prepare_request(
                state, raw, tool_definitions=[], transcript=raw,
            )
            error_key = "errors" if failure_stage == "compaction" else "generation_errors"
            behavior[error_key] = [_CodexHTTPError("unavailable", status_code=503)]
            response = await provider.chat_with_context(
                messages=prepared, max_tokens=8192, provider_context=context,
            )
            consolidate.assert_not_awaited()
            if mode in {"compatible", "smaller_window"}:
                fallback.chat_with_context.assert_awaited_once()
                forwarded = fallback.chat_with_context.await_args.kwargs["provider_context"]
                if failure_stage == "compaction":
                    assert forwarded.conversation_state == context.conversation_state
                    assert bodies[1]["input"][-1] == {"type": "compaction_trigger"}
                else:
                    assert any(
                        item.get("type") == "compaction"
                        for item in forwarded.conversation_state.payload["items"]
                    )
                assert forwarded.compaction_input_budget == fallback_window - 8192 - 1024
                assert forwarded.context_window_tokens == fallback_window
            else:
                fallback.chat_with_context.assert_not_awaited()
                assert len(bodies) == (1 if failure_stage == "compaction" else 2)
            if mode == "compatible":
                assert response.content == "done"
                assert response.provider_compaction_applied is True
                assert len(bodies) == 3
                assert bodies[-1]["input"][-1]["output"] == raw[-1]["content"]
            else:
                assert response.finish_reason == "error"
                if mode == "smaller_window":
                    assert response.error_kind == "context_window_exceeded"
                    assert response.error_should_retry is False
                    assert len(bodies) == 2
                state.conversation.observe_response(response, raw)
                assert context.conversation_state is not None
                saved = state.conversation.checkpoint(raw)
                assert saved.pending_messages == context.conversation_state.pending_messages
                if mode == "smaller_window" or failure_stage == "generation":
                    assert any(item.get("type") == "compaction" for item in saved.payload["items"])
                else:
                    assert saved == context.conversation_state

    # Compaction checkpoint failure aborts retry and fallback (non-stream and stream).
    for stream in (False, True):
        bodies, _ = _reset_transport(transport)
        primary = OpenAICodexProvider()
        fallback = AsyncMock()
        provider = FallbackProvider(
            primary=primary,
            fallback_presets=[ModelPresetConfig(model=primary.default_model, provider="openai_codex")],
            provider_factory=fallback,
        )
        commit = AsyncMock(side_effect=OSError("synthetic checkpoint failure"))
        state, raw, _ = _request_state(provider, checkpoint_callback=commit)
        prepared, context = await ContextGovernor().prepare_request(
            state, raw, tool_definitions=[], transcript=raw,
        )
        with monkeypatch.context() as mp:
            mp.setattr(LLMProvider, "_sleep_with_heartbeat", AsyncMock())
            call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
            with pytest.raises(ProviderStateCommitError):
                await call(prepared, max_tokens=8192, provider_context=context)
        commit.assert_awaited_once()
        fallback.assert_not_called()
        assert len(bodies) == 1
        assert state.conversation.checkpoint(raw) == context.conversation_state
        await provider.aclose()

    # Finalization compaction commit failure preserves previous checkpoint.
    bodies, behavior = _reset_transport(transport)
    case_dir = tmp_path / "finalization_commit_failure"
    case_dir.mkdir()
    provider = OpenAICodexProvider()
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=case_dir, max_tool_iterations=1,
        model=provider.default_model, context_window_tokens=200_000,
    )
    source = case_dir / "source.py"
    source.write_text("synthetic source", encoding="utf-8")
    behavior["tool_call"] = ToolCallRequest("read-1", "read_file", {"path": str(source)})
    checkpoint = loop.sessions.state.checkpoint_view
    drafts = []

    async def fail_compaction_commit(session, payload):
        if payload["phase"] == "model_input":
            drafts.append(session)
            raise OSError("synthetic checkpoint failure")
        await checkpoint(session, payload)

    with monkeypatch.context() as mp:
        mp.setattr(loop.sessions.state, "checkpoint_view", fail_compaction_commit)
        try:
            with pytest.raises(ProviderStateCommitError):
                await loop.process_direct("Read source.py", session_key="cli:commit-failure")
            assert len(bodies) == 2
            assert bodies[-1]["input"][-1] == {"type": "compaction_trigger"}
            saved = await loop.sessions.state.read("cli:commit-failure")
            assert saved.metadata[RUNTIME_CHECKPOINT_KEY]["phase"] == "tools_completed"
            assert saved.provider_state.payload["context_tokens"] == 180_010
            assert len(drafts) == 1
            assert drafts[0].provider_state == saved.provider_state
            assert drafts[0].metadata[RUNTIME_CHECKPOINT_KEY] == saved.metadata[RUNTIME_CHECKPOINT_KEY]
        finally:
            await loop.aclose()


async def test_compaction_survives_stop_restore_and_sdk_ephemeral(transport, tmp_path, monkeypatch):
    # Compaction survives stop, restart, temporary fallback, and checkpoint cancellation.
    for mode, cancel_at in (
        ("stop", "generation"),
        ("restart", "generation"),
        ("temporary", "generation"),
        ("stop", "checkpoint"),
    ):
        bodies, behavior = _reset_transport(transport)
        case_dir = tmp_path / f"restore_{mode}_{cancel_at}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            provider = OpenAICodexProvider()
            if mode == "temporary":
                provider = FallbackProvider(
                    primary=provider,
                    fallback_presets=[ModelPresetConfig(
                        model=provider.default_model, provider="openai_codex",
                        context_window_tokens=200_000,
                    )],
                    provider_factory=lambda _preset: OpenAICodexProvider(),
                )
                mp.setattr(LLMProvider, "_sleep_with_heartbeat", AsyncMock())
            loop = make_agent_loop(
                bus=MessageBus(), provider=provider, workspace=case_dir,
                model=provider.get_default_model(), context_window_tokens=200_000,
            )
            key = "websocket:compaction-recovery"
            if mode == "temporary":
                await loop.sessions.state.register_transient(key)
            else:
                await loop.sessions.state.get(key)
            source = case_dir / "source.py"
            source.write_text("synthetic source evidence\n" * 100, encoding="utf-8")
            tool = loop.tools.get("read_file")
            execute = AsyncMock(wraps=tool.execute)
            mp.setattr(tool, "execute", execute)
            behavior["tool_call"] = ToolCallRequest("read-1", "read_file", {"path": str(source)})
            entered = asyncio.Event()
            settle = asyncio.Event()
            failures_left = 1 + len(LLMProvider._CHAT_RETRY_DELAYS) if mode == "temporary" else 0

            async def generation():
                nonlocal failures_left
                if failures_left:
                    failures_left -= 1
                    raise httpx.ConnectError("synthetic primary failure before temporary-session fallback")
                entered.set()
                await asyncio.Event().wait()

            if cancel_at == "generation":
                behavior["on_generation"] = generation
            else:
                checkpoint = loop.sessions.state.checkpoint_view

                async def gated_checkpoint(session, payload, _cp=checkpoint, _entered=entered, _settle=settle):
                    if payload["phase"] == "model_input":
                        _entered.set()
                        await _settle.wait()
                    await _cp(session, payload)

                mp.setattr(loop.sessions.state, "checkpoint_view", gated_checkpoint)
            if mode == "restart":
                loop.preserve_inflight_turns_on_shutdown()
            request = InboundMessage(
                channel="websocket", sender_id="user", chat_id="compaction-recovery",
                content="Read source.py and explain it.",
            )
            task = asyncio.create_task(loop._dispatch_one(request, asyncio.Queue()))
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
            finally:
                task.cancel()
                settle.set()
                with pytest.raises(asyncio.CancelledError):
                    await task
            behavior["on_generation"] = None
            if mode == "restart":
                await loop.aclose()
                sessions = SessionManager(case_dir)
                restored = await sessions.state.read(key)
                checkpoint_data = restored.metadata[RUNTIME_CHECKPOINT_KEY]
                assert checkpoint_data["phase"] == "model_input"
                assert runtime_checkpoint_is_well_formed(checkpoint_data)
                assert [row["role"] for row in checkpoint_data["preceding_messages"]] == ["assistant", "tool"]
                assert restore_runtime_checkpoint(restored)
                await sessions.state.finish_turn(restored)
                provider = OpenAICodexProvider()
                loop = make_agent_loop(
                    bus=MessageBus(), provider=provider, workspace=case_dir, session_manager=sessions,
                    model=provider.default_model, context_window_tokens=200_000,
                )
            try:
                restored = await loop.sessions.state.read(key)
                assert [row["role"] for row in restored.messages] == ["user", "assistant", "tool"]
                saved = restored.provider_state
                assert saved is not None
                assert [item.get("type") for item in saved.payload["items"]][-2:] == [
                    "compaction", "function_call",
                ]
                assert [row["tool_call_id"] for row in saved.pending_messages if row["role"] == "tool"] == ["read-1"]
                if mode == "temporary":
                    assert SessionManager(case_dir).read_session_file(key) is None
                await loop._dispatch_one(InboundMessage(
                    channel="websocket", sender_id="user", chat_id="compaction-recovery", content="Continue",
                ), asyncio.Queue())
                assert sum(body["input"][-1].get("type") == "compaction_trigger" for body in bodies) == 1
                pending = [item for item in bodies[-1]["input"] if item.get("type") == "function_call_output"]
                assert len(pending) == 1 and pending[0]["call_id"] == "read-1"
                assert "synthetic source evidence" in pending[0]["output"]
                execute.assert_awaited_once()
                final = await loop.sessions.state.read(key)
                assert [row["role"] for row in final.messages] == ["user", "assistant", "tool", "user", "assistant"]
                assert final.provider_state is not None
                if mode == "temporary":
                    assert loop.sessions.read_session_file(key) is None
                    assert not (case_dir / ".nanobot" / "tool-results").exists()
            finally:
                await loop.aclose()

    # SDK ephemeral compaction does not commit to session owner (new or existing session).
    from nanobot import Nanobot

    for existing in (False, True):
        bodies, behavior = _reset_transport(transport)
        case_dir = tmp_path / f"sdk_ephemeral_{existing}"
        case_dir.mkdir()
        provider = OpenAICodexProvider()
        loop = make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=case_dir,
            model=provider.default_model, context_window_tokens=200_000,
        )
        bot = Nanobot(loop)
        key = "sdk:compaction"
        durable_state = build_responses_state(
            provider=provider._responses_state_provider(), model="gpt-5.6-sol",
            input_items=[{"role": "user", "content": "durable question"}],
            output_items=[{"role": "assistant", "content": "durable answer"}],
            usage=LLMUsage.reported(input_tokens=100, output_tokens=10),
        )
        if existing:
            session = await loop.sessions.state.get(key)
            session.add_message("user", "durable question")
            session.add_message("assistant", "durable answer")
            session.provider_state = durable_state
            await loop.sessions.state.prepare_input(session)
        before = loop.sessions.read_session_file(key)
        source = case_dir / "source.py"
        source.write_text("synthetic private source", encoding="utf-8")
        behavior["tool_call"] = ToolCallRequest("read-1", "read_file", {"path": str(source)})
        try:
            result = await bot.run("Read source.py", session_key=key, ephemeral=True)
            assert result.content == "done"
            assert len(bodies) == 4  # Tool call, compaction, generation, memory-only summary.
            assert bodies[1]["input"][-1] == {"type": "compaction_trigger"}
            assert bodies[3]["input"][0]["type"] == "compaction"
            assert loop.sessions.read_session_file(key) == before
            current = await loop.sessions.state.read(key)
            if existing:
                assert current is not None and current.provider_state == durable_state
            else:
                assert current is None
        finally:
            await bot.aclose()


@pytest.fixture
def persistent_catalog(monkeypatch):
    from nanobot.providers.oauth_catalog_cache import OAuthModelCatalogSnapshot
    from nanobot.providers.openai_codex_provider import _parse_openai_codex_models

    models = _parse_openai_codex_models({"models": [{
        "slug": "gpt-5.6-sol", "supported_reasoning_levels": ["high", "persistent"],
        "model_messages": {
            "persistent_instructions": "Verify the result.",
            "persistent_turn_budget": {
                "instructions": "Use clock.curr_time.", "deadline_template": "Finish by {{ deadline }}.",
                "budget_seconds": 3600, "refresh_interval_seconds": 1800,
            },
        },
    }]})
    monkeypatch.setattr(
        "nanobot.providers.openai_codex_provider.get_openai_codex_model_catalog",
        lambda _: OAuthModelCatalogSnapshot(models, "remote", 0),
    )


async def test_persistent_budget_survives_tool_and_native_compaction(transport, tmp_path, persistent_catalog):
    provider = OpenAICodexProvider()
    provider.generation = GenerationSettings(reasoning_effort="persistent")
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path,
        model=provider.default_model, context_window_tokens=200_000,
    )
    bodies, behavior = transport
    behavior["tool_call"] = ToolCallRequest("time-1", "clock", {})
    try:
        await loop.process_direct("Check the time", session_key="cli:budget")
        first = bodies[0]
        assert first["reasoning"]["effort"] == "disabled"
        assert "Verify the result." in first["instructions"]
        assert any(tool.get("name") == "clock" for tool in first["tools"])
        _, compact, last, summary = bodies
        assert compact["input"][-1].get("type") == "compaction_trigger"
        assert "<persistent_mode>" not in compact["instructions"]
        assert "<persistent_mode>" not in summary["instructions"]
        assert first["instructions"] == last["instructions"]
        reminder = last["input"][-1]["content"]
        assert "Finish by " in reminder and "{{ deadline }}" not in reminder
        assert reminder.split("Finish by ")[1] == first["input"][-1]["content"].split("Finish by ")[1]
        from nanobot.providers.codex_persistent import is_time_reminder

        assert sum(1 for item in last["input"] if is_time_reminder(item)) == 1
        assert "clock.curr_time" not in last["instructions"]
        outputs = [item["output"] for item in last["input"] if item.get("type") == "function_call_output"]
        assert len(outputs) == 1 and "UTC" in outputs[0]
        assert loop.tools.has("clock")
    finally:
        await loop.aclose()


@pytest.mark.parametrize("effort", ["high", "persistent"])
async def test_restricted_tools_do_not_change_effort(transport, tmp_path, persistent_catalog, effort):
    provider = OpenAICodexProvider()
    provider.generation = GenerationSettings(reasoning_effort=effort)
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path, model=provider.default_model,
    )
    bodies, _ = transport
    try:
        restricted = loop.tools.excluding(frozenset({"clock"}))
        await loop.process_direct("Hello", session_key="cli:clock", tools=restricted)
        first = bodies[0]
        assert not any(tool.get("name") == "clock" for tool in first["tools"])
        assert "clock.curr_time" not in first["instructions"]
        assert ("Finish by " in json.dumps(first["input"])) == (effort == "persistent")
        assert first["reasoning"]["effort"] == ("disabled" if effort == "persistent" else "high")
    finally:
        await loop.aclose()


async def test_clock_stays_available_across_effort_changes(transport, tmp_path, persistent_catalog):
    from nanobot.providers.model_options import ModelOptions

    provider = OpenAICodexProvider()
    provider.generation = GenerationSettings(reasoning_effort="high")
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path, model=provider.default_model,
    )
    bodies, behavior = transport
    behavior["tool_call"] = ToolCallRequest("time-1", "clock", {})
    try:
        await loop.process_direct("Check the time", session_key="cli:high")
        first = bodies[0]
        assert first["reasoning"]["effort"] == "high"
        assert any(tool.get("name") == "clock" for tool in first["tools"])
        assert "<persistent_mode>" not in first["instructions"]
        assert "UTC" in next(item["output"] for body in bodies for item in body["input"]
                             if item.get("type") == "function_call_output")
        for effort in ("persistent", "high"):
            bodies.clear()
            await loop.process_direct(
                "Hello", session_key="cli:high", runtime=loop.llm_runtime().with_model_options(ModelOptions(effort)),
            )
            assert bodies[0]["tools"] == first["tools"]
            assert ("<persistent_mode>" in bodies[0]["instructions"]) == (effort == "persistent")
            assert ("Finish by " in json.dumps(bodies[0]["input"])) == (effort == "persistent")
    finally:
        await loop.aclose()


async def test_persistent_works_via_extra_body_and_fallback_and_excludes_dream(
    transport, tmp_path, persistent_catalog,
):
    from nanobot.providers.fallback_provider import FallbackProvider

    bodies, behavior = transport
    # 1. Preset opting into persistent via extra_body still receives policy and budget.
    extra_provider = OpenAICodexProvider(extra_body={"reasoning": {"effort": "persistent"}})
    extra_loop = make_agent_loop(
        bus=MessageBus(), provider=extra_provider, workspace=tmp_path, model=extra_provider.default_model,
    )
    try:
        await extra_loop.process_direct("Check extra_body", session_key="cli:extra")
        assert "<persistent_mode>" in bodies[0]["instructions"]
        assert "Finish by " in json.dumps(bodies[0]["input"])
        assert bodies[0]["reasoning"]["effort"] == "disabled"
    finally:
        await extra_loop.aclose()

    # 2. Dream runs never receive persistent guidance, deadlines, or clock even on Codex Persistent.
    bodies.clear()
    dream_provider = OpenAICodexProvider()
    dream_provider.generation = GenerationSettings(reasoning_effort="persistent")
    dream_loop = make_agent_loop(
        bus=MessageBus(), provider=dream_provider, workspace=tmp_path, model=dream_provider.default_model,
    )
    try:
        await dream_loop.process_direct("Consolidate memory", session_key="dream:20261218-100000-test", ephemeral=True)
        assert "<persistent_mode>" not in bodies[0]["instructions"]
        assert "Finish by " not in json.dumps(bodies[0]["input"])
        assert not any(tool.get("name") == "clock" for tool in bodies[0]["tools"])
    finally:
        await dream_loop.aclose()

    # 3. Failing over from a non-Codex primary to a Codex Persistent preset keeps one turn budget across tool calls.
    bodies.clear()
    behavior["tool_call"] = ToolCallRequest("time-fb", "clock", {})

    class _FailingPrimary(LLMProvider):
        def __init__(self) -> None:
            super().__init__(provider_name="anthropic")

        def get_default_model(self) -> str:
            return "claude-primary"

        async def chat(self, messages, **_kwargs):
            return LLMResponse(content="quota exceeded", finish_reason="error", error_status_code=402, error_should_retry=False)

    fallback_preset = ModelPresetConfig(
        provider="openai_codex", model="openai-codex/gpt-5.6-sol", reasoning_effort="persistent",
    )
    fallback_provider = FallbackProvider(
        primary=_FailingPrimary(),
        fallback_presets=[fallback_preset],
        provider_factory=lambda preset: OpenAICodexProvider(default_model=preset.model),
        fallback_preset_names=["codex-persistent"],
    )
    fb_loop = make_agent_loop(
        bus=MessageBus(), provider=fallback_provider, workspace=tmp_path, model="claude-primary",
    )
    try:
        await fb_loop.process_direct("Check fallback", session_key="cli:fallback")
        assert len(bodies) == 2
        assert "<persistent_mode>" in bodies[0]["instructions"]
        assert bodies[0]["instructions"] == bodies[1]["instructions"]
        d0 = bodies[0]["input"][-1]["content"].split("Finish by ")[1]
        d1 = bodies[1]["input"][-1]["content"].split("Finish by ")[1]
        assert d0 == d1
    finally:
        await fb_loop.aclose()
