"""Provenance transport at real runner and session boundaries."""

from __future__ import annotations

import threading
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from agent.session_helpers import make_agent_loop
from nanobot.agent.prompt_usage import PROMPT_USAGE_PREFIX_KEY, PromptUsagePrefix
from nanobot.agent.runner import AgentRunner
from nanobot.agent.subagent_sessions import SubagentSessions
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse, LLMUsage, ProviderConversationState
from nanobot.utils.llm_runtime import LLMRuntime

_USAGE = LLMUsage.reported(input_tokens=63, output_tokens=5)


def _spec(*responses: LLMResponse):
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test-route"
    provider.chat_stream_with_retry = AsyncMock(side_effect=responses)
    provider.can_resume_conversation_state.return_value = True
    return make_run_spec(
        provider, model="test-model", initial_messages=[{"role": "user", "content": "hello"}],
        context_window_tokens=0, tools=ToolRegistry(), max_iterations=3, max_tool_result_chars=16000,
    )


async def test_independent_receipt_survives_resumed_round_without_rehash(monkeypatch):
    state = ProviderConversationState(kind="test", provider="test-route", model="test-model", version=1)
    spec = _spec(
        LLMResponse(content="partial", finish_reason="length", usage=LLMUsage.reported(input_tokens=40, output_tokens=10)),
        LLMResponse(content="", usage=_USAGE, provider_state=state),
        LLMResponse(content="done", usage=LLMUsage.reported(input_tokens=400, output_tokens=5)),
    )
    capture = PromptUsagePrefix.capture
    capture_threads = []

    def observe(**kwargs):
        capture_threads.append(threading.get_ident())
        return capture(**kwargs)

    monkeypatch.setattr(PromptUsagePrefix, "capture", staticmethod(observe))
    result = await AgentRunner().run(spec)
    first, latest, resumed = spec.runtime.provider.chat_stream_with_retry.await_args_list
    assert first.kwargs["provider_context"].conversation_state is None
    assert latest.kwargs["provider_context"].conversation_state is None
    assert resumed.kwargs["provider_context"].conversation_state is not None
    assert len(capture_threads) == 2 and threading.get_ident() not in capture_threads
    assert result.prompt_usage_prefix == capture(
        provider="test-route", model="test-model", messages=latest.kwargs["messages"],
        tools=latest.kwargs["tools"], input_tokens=_USAGE.input_tokens,
    )
    assert result.usage.input_tokens == 503


@pytest.mark.parametrize("response", [
    LLMResponse(content="done", usage=_USAGE + _USAGE),
    LLMResponse(content="done", usage=LLMUsage.estimated(input_tokens=44, output_tokens=1)),
    LLMResponse(content="done", usage=LLMUsage.reported(input_tokens=0, output_tokens=15)),
    LLMResponse(content="done", usage=_USAGE, is_fallback=True),
    LLMResponse(content="failed", usage=_USAGE, finish_reason="error"),
], ids=["aggregate", "estimated", "missing-input", "fallback-provider", "error"])
async def test_unverified_response_is_not_exported_as_prompt_usage(response):
    spec = _spec(response)
    result = await AgentRunner().run(spec)
    assert result.usage.total_tokens == response.usage.total_tokens
    assert result.prompt_usage_prefix is None


async def test_report_after_native_compaction_does_not_attest_to_visible_history():
    spec = _spec(
        LLMResponse(content="", usage=_USAGE, provider_compaction_applied=True),
        LLMResponse(content="done", usage=_USAGE),
    )
    result = await AgentRunner().run(spec)
    assert result.final_content == "done"
    assert result.prompt_usage_prefix is None


class _ReportingProvider(LLMProvider):
    def __init__(self, response):
        super().__init__(provider_name="test-route")
        self.response = response
        self.request = None

    def get_default_model(self):
        return "test-model"

    async def chat(self, **kwargs):
        self.request = kwargs
        return self.response


async def test_persisted_receipt_seeds_next_run_after_restart(tmp_path):
    def open_loop(response):
        return make_agent_loop(
            bus=MessageBus(), workspace=tmp_path, model="test-model", provider=_ReportingProvider(response),
        )

    key = "cli:prefix-test"
    loop = open_loop(LLMResponse(content="ok", usage=_USAGE))
    try:
        await loop.process_direct("hello", session_key=key)
        session = await loop.sessions.state.get(key)
        receipt = PromptUsagePrefix.from_dict(session.metadata[PROMPT_USAGE_PREFIX_KEY])
        assert receipt is not None and receipt.input_tokens == _USAGE.input_tokens
        original = loop.provider.request
    finally:
        await loop.aclose()

    loop = open_loop(LLMResponse(content="ok"))
    try:
        run = AsyncMock(wraps=loop.runner.run)
        loop.runner.run = run
        await loop.process_direct("go on", session_key=key)
        assert run.await_args.args[0].prompt_usage_prefix == receipt
        request = loop.provider.request
        wire_messages = LLMProvider._sanitize_empty_content
        assert wire_messages(request["messages"][:receipt.message_count]) == wire_messages(original["messages"])
        assert original["tools"] == request["tools"]
        assert receipt.estimate(
            provider=loop.provider.provider_name, model=request["model"],
            messages=request["messages"], tools=request["tools"],
        ) is not None
        session = await loop.sessions.state.get(key)
        assert session.metadata[PROMPT_USAGE_PREFIX_KEY] == receipt.to_dict()
    finally:
        await loop.aclose()


async def test_subagent_receipt_is_committed_to_its_own_session(tmp_path):
    provider = _ReportingProvider(LLMResponse(content="child done", usage=_USAGE))
    loop = make_agent_loop(bus=MessageBus(), workspace=tmp_path, provider=provider, model="test-model")
    key = "cli:parent"
    try:
        await loop.sessions.state.get(key)
        result = await loop.subagents.run_inline(
            "work", session_key=key, runtime=LLMRuntime.capture(provider, "test-model", context_window_tokens=128_000),
        )
        assert "child done" in result
        task_id, = await loop.subagents.read_statuses_for_session(key)
        child = await loop.sessions.state.get(SubagentSessions.key(task_id))
        assert child.metadata[PROMPT_USAGE_PREFIX_KEY]["input_tokens"] == _USAGE.input_tokens
        assert PROMPT_USAGE_PREFIX_KEY not in (await loop.sessions.state.get(key)).metadata
    finally:
        await loop.aclose()
