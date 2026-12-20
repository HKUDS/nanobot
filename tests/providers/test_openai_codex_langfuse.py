import asyncio
import sys
import types
from importlib.machinery import ModuleSpec
from types import SimpleNamespace
from typing import Any

import pytest

import nanobot.providers.base as provider_base
from nanobot.providers.openai_codex_provider import OpenAICodexProvider, _CodexHTTPError
from nanobot.providers.openai_responses import build_responses_state

LANGFUSE_MISSING_WARNING = (
    "LANGFUSE_SECRET_KEY is set but langfuse is not installed; "
    "run `nanobot plugins enable langfuse` to enable tracing"
)


def _mock_codex_token(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake_token(**_kwargs):
        return SimpleNamespace(account_id="acct", access="token")

    monkeypatch.setattr(
        "nanobot.providers.openai_codex_provider.get_codex_token",
        fake_token,
    )


class _WarningCaptureLogger:
    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    def warning(self, *args: Any, **kwargs: Any) -> None:
        self.calls.append((args[0], args[1:]))

    def exception(self, message: str, *args: Any, **kwargs: Any) -> None:
        raise AssertionError("Codex diagnostics must not log exception tracebacks")


def _capture_codex_warnings(monkeypatch: pytest.MonkeyPatch) -> _WarningCaptureLogger:
    capture = _WarningCaptureLogger()
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.logger", capture)
    return capture


class _FakeGeneration:
    def __init__(self, start_kwargs: dict[str, Any]) -> None:
        self.start_kwargs = start_kwargs
        self.update_calls: list[dict[str, Any]] = []
        self.end_calls = 0

    def update(self, **kwargs: Any) -> None:
        self.update_calls.append(kwargs)

    def end(self) -> None:
        self.end_calls += 1


def _install_fake_langfuse(monkeypatch: pytest.MonkeyPatch, start_observation) -> None:
    """Insert a fake ``langfuse`` module so ``from langfuse import get_client`` resolves."""
    fake_module = types.ModuleType("langfuse")
    fake_module.__spec__ = ModuleSpec("langfuse", loader=None)
    fake_module.get_client = lambda: SimpleNamespace(start_observation=start_observation)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "langfuse", fake_module)


@pytest.fixture
def generations(monkeypatch):
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "secret")
    _mock_codex_token(monkeypatch)
    generations: list[_FakeGeneration] = []

    def start_observation(**kwargs: Any) -> _FakeGeneration:
        gen = _FakeGeneration(kwargs)
        generations.append(gen)
        return gen

    _install_fake_langfuse(monkeypatch, start_observation)
    return generations


async def _fake_request_success(*_args, **_kwargs) -> provider_base.LLMResponse:
    return provider_base.LLMResponse(
        content="hello",
        usage=provider_base.LLMUsage.reported(input_tokens=1, output_tokens=2, total_tokens=3),
    )


async def test_codex_langfuse_disabled_missing_or_broken_never_breaks_call(monkeypatch) -> None:
    # 1. Missing langfuse package warns and call still succeeds
    with monkeypatch.context() as mp:
        mp.setenv("LANGFUSE_SECRET_KEY", "secret")
        mp.setattr("importlib.util.find_spec", lambda name: None)
        capture = _capture_codex_warnings(mp)
        _mock_codex_token(mp)
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", _fake_request_success)
        result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
        assert result.content == "hello"
        assert capture.calls == [(LANGFUSE_MISSING_WARNING, ())]

    # 2. Tracing disabled (missing key or feature switch off) skips find_spec without warnings
    for enabled in (True, False):
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.providers.langfuse.enabled", enabled)
            if enabled:
                mp.delenv("LANGFUSE_SECRET_KEY", raising=False)
            else:
                mp.setenv("LANGFUSE_SECRET_KEY", "test-secret")
            capture = _capture_codex_warnings(mp)
            _mock_codex_token(mp)
            find_spec_calls: list[str] = []
            mp.setattr("importlib.util.find_spec", lambda name: find_spec_calls.append(name))
            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", _fake_request_success)
            result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
            assert result.content == "hello", enabled
            assert capture.calls == [], enabled
            assert find_spec_calls == [], enabled

    # 3. Tracing start_observation failure warns without breaking call
    with monkeypatch.context() as mp:
        mp.setenv("LANGFUSE_SECRET_KEY", "secret")
        _mock_codex_token(mp)
        capture = _capture_codex_warnings(mp)

        def broken_start_observation(**_kwargs: Any):
            raise RuntimeError("langfuse backend unreachable")

        _install_fake_langfuse(mp, broken_start_observation)
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", _fake_request_success)
        result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
        assert result.content == "hello"
        assert len(capture.calls) == 1
        assert "Langfuse tracing failed for Codex request" in capture.calls[0][0]

    # 4. Detection (find_spec) failure warns without breaking call
    with monkeypatch.context() as mp:
        mp.setenv("LANGFUSE_SECRET_KEY", "secret")
        _mock_codex_token(mp)
        capture = _capture_codex_warnings(mp)

        def broken_find_spec(name: str):
            raise ValueError("corrupt module cache")

        mp.setattr("importlib.util.find_spec", broken_find_spec)
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", _fake_request_success)
        result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
        assert result.content == "hello"
        assert len(capture.calls) == 1
        assert "Langfuse tracing failed for Codex request" in capture.calls[0][0]

    # 5. Generation still ends when update() raises
    with monkeypatch.context() as mp:
        mp.setenv("LANGFUSE_SECRET_KEY", "secret")
        _mock_codex_token(mp)
        capture = _capture_codex_warnings(mp)
        gens: list[_FakeGeneration] = []

        def start_obs(**kwargs: Any) -> _FakeGeneration:
            gen = _FakeGeneration(kwargs)
            gens.append(gen)
            return gen

        _install_fake_langfuse(mp, start_obs)

        def fail_update(self, **_kwargs):
            raise RuntimeError("langfuse update failed")

        mp.setattr(_FakeGeneration, "update", fail_update)
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", _fake_request_success)
        result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
        assert result.content == "hello"
        assert len(gens) == 1
        assert gens[0].end_calls == 1
        assert len(capture.calls) == 1
        assert "Langfuse tracing failed for Codex request" in capture.calls[0][0]


async def test_codex_langfuse_records_success_usage_error_and_cancellation(
    monkeypatch, generations,
) -> None:
    # 1. Success cases record generation fields and cache usage details
    usage_cases = [
        ("unreported-cache", {}, {"input": 100, "output": 20, "total": 120}),
        (
            "zero-cache",
            {"cache_read_tokens": 0},
            {"input": 100, "output": 20, "total": 120, "input_cached_tokens": 0},
        ),
        (
            "cache-read",
            {"cache_read_tokens": 80},
            {"input": 20, "output": 20, "total": 120, "input_cached_tokens": 80},
        ),
        (
            "cache-write",
            {"cache_write_tokens": 20},
            {"input": 80, "output": 20, "total": 120, "input_cache_creation": 20},
        ),
    ]
    for label, cache_counts, expected_usage_details in usage_cases:
        generations.clear()
        with monkeypatch.context() as mp:
            async def fake_request(*_args, _cc=cache_counts, **_kwargs):
                return provider_base.LLMResponse(
                    content="hello",
                    usage=provider_base.LLMUsage.reported(
                        input_tokens=100, output_tokens=20, total_tokens=120, **_cc,
                    ),
                )

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request)
            result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
            assert result.content == "hello", label
            assert len(generations) == 1, label
            gen = generations[0]
            assert gen.start_kwargs["name"] == "codex_request", label
            assert gen.start_kwargs["as_type"] == "generation", label
            assert gen.start_kwargs["model"] == "gpt-5.6-sol", label
            assert gen.update_calls[-1]["output"] == "hello", label
            assert gen.update_calls[-1]["usage_details"] == expected_usage_details, label
            assert gen.end_calls == 1, label

    # 2. HTTP error records ERROR level & status_message while returning original error
    generations.clear()
    with monkeypatch.context() as mp:
        async def fake_request_error(*_args, **_kwargs):
            raise _CodexHTTPError("boom", status_code=500)

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request_error)
        result = await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
        assert result.finish_reason == "error"
        assert result.error_status_code == 500
        assert len(generations) == 1
        gen = generations[0]
        assert gen.update_calls[-1]["level"] == "ERROR"
        assert gen.update_calls[-1]["status_message"] == result.content
        assert gen.end_calls == 1

    # 3. Cancellation ends generation without update
    generations.clear()
    with monkeypatch.context() as mp:
        async def fake_request_cancelled(*_args, **_kwargs):
            raise asyncio.CancelledError()

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request_cancelled)
        with pytest.raises(asyncio.CancelledError):
            await OpenAICodexProvider().chat([{"role": "user", "content": "hi"}])
        assert len(generations) == 1
        assert generations[0].end_calls == 1
        assert generations[0].update_calls == []


async def test_codex_langfuse_traces_wire_body_after_normalization(
    monkeypatch, generations,
) -> None:
    provider = OpenAICodexProvider(
        default_model="openai-codex/gpt-5.6-sol",
        extra_body={"model": "openai-codex/override-model"},
    )
    state = build_responses_state(
        provider=provider._responses_state_provider(),
        model="gpt-5.6-sol",
        input_items=[{
            "id": "msg_user",
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "Check the weather"}],
        }],
        output_items=[
            {
                "id": "rs_reasoning",
                "type": "reasoning",
                "encrypted_content": "opaque reasoning",
                "summary": [],
            },
            {
                "id": "fc_read",
                "type": "function_call",
                "call_id": "call_read",
                "name": "read_file",
                "arguments": '{"path":"weather/SKILL.md"}',
                "status": "completed",
            },
        ],
    )
    sent_bodies: list[dict[str, Any]] = []

    async def fake_request(
        url, headers, body, verify, proxy=None, on_content_delta=None,
        on_thinking_delta=None, on_tool_call_delta=None,
    ):
        sent_bodies.append(body)
        return provider_base.LLMResponse(content="done")

    monkeypatch.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request)

    await provider.chat(
        [{"role": "user", "content": "Check the weather"}],
        provider_context=provider_base.ProviderCallContext(
            conversation_state=state.with_pending_messages([{
                "role": "tool",
                "tool_call_id": "call_read|fc_read",
                "content": "weather skill contents",
            }]),
        ),
    )

    assert len(sent_bodies) == 1
    wire_body = sent_bodies[0]
    assert all("id" not in item for item in wire_body["input"])
    assert len(generations) == 1
    gen = generations[0]
    assert gen.start_kwargs["model"] == "override-model"
    assert gen.start_kwargs["input"]["input"] == wire_body["input"]
    assert all("id" not in item for item in gen.start_kwargs["input"]["input"])


async def test_codex_langfuse_traces_native_and_rejected_compaction(
    monkeypatch, generations,
) -> None:
    # 1. Native compaction traces both codex_compaction and codex_request
    provider = OpenAICodexProvider(default_model="openai-codex/gpt-5.6-sol")
    state_provider = provider._responses_state_provider()
    state = build_responses_state(
        provider=state_provider,
        model="gpt-5.6-sol",
        input_items=[{"type": "message", "role": "user", "content": "old question"}],
        output_items=[
            {"type": "reasoning", "encrypted_content": "old opaque reasoning"},
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "old answer"}],
            },
        ],
        usage=provider_base.LLMUsage.reported(input_tokens=90, output_tokens=5, total_tokens=95),
    )

    async def fake_compact_ok(
        url, headers, body, verify, proxy=None, on_content_delta=None,
        on_thinking_delta=None, on_tool_call_delta=None,
    ):
        _ = url, headers, verify, proxy, on_content_delta, on_thinking_delta, on_tool_call_delta
        if body["input"][-1].get("type") == "compaction_trigger":
            compact_item = {"type": "compaction", "encrypted_content": "compacted opaque state"}
            return provider_base.LLMResponse(
                content=None,
                provider_state=build_responses_state(
                    provider=state_provider,
                    model="gpt-5.6-sol",
                    input_items=body["input"],
                    output_items=[compact_item],
                    usage=provider_base.LLMUsage.reported(input_tokens=95, output_tokens=2, total_tokens=97),
                ),
            )
        return provider_base.LLMResponse(
            content="done",
            usage=provider_base.LLMUsage.reported(input_tokens=5, output_tokens=1, total_tokens=6),
        )

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_compact_ok)
        response = await provider.chat_with_retry(
            [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "new question"},
            ],
            max_tokens=5,
            provider_context=provider_base.ProviderCallContext(
                conversation_state=state.with_pending_messages([
                    {"role": "user", "content": "new question"},
                ]),
                context_window_tokens=100,
            ),
        )
        assert response.content == "done"
        assert len(generations) == 2
        assert generations[0].start_kwargs["name"] == "codex_compaction"
        assert generations[1].start_kwargs["name"] == "codex_request"
        assert [gen.end_calls for gen in generations] == [1, 1]
        assert generations[1].update_calls[-1]["output"] == "done"

    # 2. Rejected compaction is recorded with ERROR level
    generations.clear()
    rejected_state = build_responses_state(
        provider=state_provider,
        model="gpt-5.6-sol",
        input_items=[{"type": "message", "role": "user", "content": "old question"}],
        output_items=[
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "old answer"}],
            },
        ],
        usage=provider_base.LLMUsage.reported(input_tokens=90, output_tokens=5, total_tokens=95),
    )

    async def fake_compact_rejected(
        url, headers, body, verify, proxy=None, on_content_delta=None,
        on_thinking_delta=None, on_tool_call_delta=None,
    ):
        if body["input"][-1].get("type") == "compaction_trigger":
            return provider_base.LLMResponse(content=None)
        return provider_base.LLMResponse(content="done")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_compact_rejected)
        response = await provider.chat_with_retry(
            [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "new question"},
            ],
            max_tokens=5,
            provider_context=provider_base.ProviderCallContext(
                conversation_state=rejected_state.with_pending_messages([
                    {"role": "user", "content": "new question"},
                ]),
                context_window_tokens=100,
            ),
        )
        assert response.content == "done"
        assert len(generations) == 2
        compaction_gen = generations[0]
        assert compaction_gen.start_kwargs["name"] == "codex_compaction"
        assert compaction_gen.update_calls[-1]["level"] == "ERROR"
        assert compaction_gen.end_calls == 1
