from __future__ import annotations

import json
import threading
from copy import deepcopy
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from agent.runner_helpers import failed_test_consolidator
from agent.session_helpers import make_agent_loop
from nanobot.agent.archive_receipt import (
    ARCHIVE_RECEIPT_KEY,
    make_archive_receipt,
    match_archive_prefix,
)
from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.agent.runner import AgentRunner, AgentRunSpec
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.tool_search import tool_view
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import Config
from nanobot.providers.base import (
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META, RuntimeContextBlock
from nanobot.session.manager import SessionManager, fork_session
from nanobot.utils.llm_runtime import LLMRuntime


class LocalProvider(LLMProvider):
    def __init__(self):
        super().__init__(provider_name="receipt-test")

    def get_default_model(self):
        return "test-model"

    async def chat(self, **kwargs):
        raise AssertionError("unexpected call")

    def can_resume_conversation_state(self, state, model=None):
        return True


def _runtime():
    return LLMRuntime.capture(
        LocalProvider(), "test-model", context_window_tokens=0,
        snapshot_signature=("route", {"api_base": "secret-url", "header": "secret-value"}),
    )


def _reported(tokens):
    return LLMUsage.reported(input_tokens=tokens, output_tokens=2)


def test_receipt_is_compact_restart_stable_and_fails_closed():
    runtime = _runtime()
    messages = [{"role": "user", "content": [{"type": "text", "text": "long prompt" * 10000, "_meta": 1}]}]
    tools = [{"name": "secret tool name", "schema": {"ordered": [1, 2]}}]
    receipt = make_archive_receipt(runtime, messages, tools, 343)
    metadata = {ARCHIVE_RECEIPT_KEY: json.loads(json.dumps(receipt))}
    serialized = json.dumps(metadata)
    assert len(serialized) < 350
    assert "secret" not in serialized and "long prompt" not in serialized
    restarted = _runtime()
    extended = [dict(messages[0], _meta={"input_id": None}), {"role": "assistant", "content": "ok"}]
    assert match_archive_prefix(metadata, restarted, extended, tools) == (1, 343)
    for other in [replace(restarted, model="other"), replace(restarted, snapshot_signature=("new",)),
                  replace(restarted, snapshot_signature=None), restarted.with_generation_overrides(reasoning_effort="high")]:
        assert match_archive_prefix(metadata, other, extended, tools) is None
    other_provider = _runtime()
    other_provider.provider.provider_name = "other-provider"
    assert match_archive_prefix(metadata, other_provider, extended, tools) is None
    assert match_archive_prefix(metadata, restarted, extended, [{"name": "other"}]) is None
    assert match_archive_prefix(metadata, restarted, extended[::-1], tools) is None
    assert match_archive_prefix(metadata, restarted, [], tools) is None
    for invalid in ({}, None, {**receipt, "input_tokens": False}, {**receipt, "message_count": -1}):
        assert match_archive_prefix({ARCHIVE_RECEIPT_KEY: invalid}, restarted, extended, tools) is None
    extended = deepcopy(extended)
    extended[0]["content"][0]["_meta"] = 2
    assert match_archive_prefix(metadata, restarted, extended, tools) is None


def test_config_built_backend_has_stable_identity_but_an_unsigned_injected_backend_does_not(monkeypatch):
    config = Config()
    monkeypatch.setattr("nanobot.providers.factory.make_provider", lambda config: LocalProvider())
    messages = [{"role": "user", "content": "question"}]
    runtime = ModelRuntimeResolver.from_config(config).runtime
    metadata = {ARCHIVE_RECEIPT_KEY: make_archive_receipt(runtime, messages, [], 12)}
    assert match_archive_prefix(metadata, ModelRuntimeResolver.from_config(config).runtime, messages, []) == (1, 12)
    injected = ModelRuntimeResolver.from_config(config, provider=LocalProvider()).runtime
    assert match_archive_prefix(metadata, injected, messages, []) is None


async def test_final_prepared_request_not_turn_usage_or_raw_transcript(monkeypatch):
    calls = []
    def record_capture(*args):
        calls.append(threading.get_ident())
        return make_archive_receipt(*args)
    monkeypatch.setattr("nanobot.agent.runner.make_archive_receipt", record_capture)
    runtime = _runtime()
    registry = ToolRegistry()
    monkeypatch.setattr(registry, "execute", AsyncMock(return_value="tool result"))
    responses = [LLMResponse(content="", tool_calls=[ToolCallRequest(id="a", name="test", arguments={})],
                             usage=_reported(11)), LLMResponse(content="done", usage=_reported(49))]
    mock = AsyncMock(side_effect=responses)
    monkeypatch.setattr(runtime.provider, "chat_stream_with_retry", mock)
    spec = AgentRunSpec(initial_messages=[{"role": "user", "content": "one"}, {"role": "user", "content": "two"}],
                        tools=registry, runtime=runtime, max_iterations=2, max_tool_result_chars=1000,
                        capture_archive_receipt=True, consolidate_history=failed_test_consolidator)
    result = await AgentRunner().run(spec)
    assert len(calls) == 1 and calls[0] != threading.get_ident()
    first, last = [call.kwargs for call in mock.await_args_list]
    assert result.stop_reason == "completed" and result.usage.input_tokens == 60
    metadata = {ARCHIVE_RECEIPT_KEY: result.archive_receipt}
    assert match_archive_prefix(metadata, runtime, first["messages"], first["tools"]) is None
    assert match_archive_prefix(metadata, runtime, last["messages"], last["tools"]) == (len(last["messages"]), 49)
    assert match_archive_prefix(metadata, runtime, result.messages, last["tools"]) is None
    reordered = [dict(reversed(m.items())) for m in last["messages"]]
    assert match_archive_prefix(metadata, runtime, reordered, last["tools"]) == (len(reordered), 49)


@pytest.mark.parametrize(("response", "resumed"), [
    (LLMResponse(content="done", usage=_reported(10), is_fallback=True), False),
    (LLMResponse(content="done", usage=_reported(10), provider_compaction_applied=True), False),
    (LLMResponse(content="done", usage=_reported(10)), True),
    (LLMResponse(content="done", usage=_reported(0)), False),
    (LLMResponse(content="done", usage=_reported(10) + _reported(5)), False),
    (LLMResponse(content="done", usage=None), False),
    (LLMResponse(content="error", finish_reason="error", usage=_reported(10)), False),
    (LLMResponse(content="no", finish_reason="refusal", usage=_reported(10)), False),
])
async def test_ineligible_final_response_yields_no_receipt(monkeypatch, response, resumed):
    runtime = _runtime()
    monkeypatch.setattr(runtime.provider, "chat_stream_with_retry", AsyncMock(return_value=response))
    spec = AgentRunSpec(initial_messages=[{"role": "user", "content": "hello"}], tools=ToolRegistry(),
                        runtime=runtime, max_iterations=1, max_tool_result_chars=1000, capture_archive_receipt=True,
                        consolidate_history=failed_test_consolidator,
                        provider_state=ProviderConversationState(kind="test", model=runtime.model,
                            provider="receipt-test", version=1, payload={}) if resumed else None)
    assert (await AgentRunner().run(spec)).archive_receipt is None


async def test_durable_turn_receipt_matches_rebuilt_runtime_blocks_and_preserves_verified_prefix_across_fallback(
    tmp_path, monkeypatch,
):
    runtime = _runtime()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=runtime.provider,
                           provider_signature=runtime.snapshot_signature)
    manager = SessionManager(tmp_path)  # separate SQLite reader with no shared cache
    key = "cli:receipt"
    request = AsyncMock(return_value=LLMResponse(content="reply", usage=_reported(83)))
    monkeypatch.setattr(runtime.provider, "chat_stream_with_retry", request)
    try:
        await loop._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="receipt", content="query",
            metadata={RUNTIME_CONTEXT_INPUT_META: [RuntimeContextBlock(source="test", content="runtime facts")]}))
        assert request.await_count == 1
        stored = manager.get_or_create(key)
        history = loop._build_compaction_messages(history=stored.get_text_history(), current_message=None, channel="cli")
        sent = request.await_args.kwargs["messages"]
        assert "runtime facts" in sent[-1]["content"] and sent[-1]["_meta"] != history[len(sent) - 1]["_meta"]
        tools = tool_view(loop.tools).get_definitions()
        fresh_runtime = replace(loop.runtime_resolver.runtime, provider=LocalProvider())
        assert match_archive_prefix(stored.metadata, fresh_runtime, history, tools) == (len(sent), 83)
        assert ARCHIVE_RECEIPT_KEY not in fork_session(stored, "cli:fork", 1).metadata
        stored.commit_summary_checkpoint("summary")
        assert ARCHIVE_RECEIPT_KEY not in stored.metadata

        # A fallback turn never records fallback usage; the earlier self-verifying primary
        # prefix remains valid for messages[:len(sent)] while later messages are counted as delta.
        request.return_value = LLMResponse(content="fallback", usage=_reported(89), is_fallback=True)
        await loop._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="receipt", content="next"))
        assert request.await_count == 2
        after_fallback = manager.get_or_create(key)
        history2 = loop._build_compaction_messages(
            history=after_fallback.get_text_history(), current_message=None, channel="cli",
        )
        assert len(history2) > len(sent)
        assert match_archive_prefix(after_fallback.metadata, fresh_runtime, history2, tools) == (len(sent), 83)

        # The next primary turn advances the receipt to the new verified prefix.
        request.return_value = LLMResponse(content="primary again", usage=_reported(140))
        await loop._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="receipt", content="third"))
        sent3 = request.await_args.kwargs["messages"]
        after_third = manager.get_or_create(key)
        history3 = loop._build_compaction_messages(
            history=after_third.get_text_history(), current_message=None, channel="cli",
        )
        assert match_archive_prefix(after_third.metadata, fresh_runtime, history3, tools) == (len(sent3), 140)
    finally:
        await loop.aclose()
