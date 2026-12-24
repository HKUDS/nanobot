from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from nanobot.providers.anthropic_provider import AnthropicProvider
from nanobot.providers.base import LLMResponse

_LONG_REQUEST_MESSAGE = (
    "Streaming is required for operations that may take longer than 10 minutes. "
    "See https://github.com/anthropics/anthropic-sdk-python#long-requests for more details"
)


def _make_mock_provider(
    model: str = "claude-sonnet-4-6",
    *,
    api_key: str = "sk-test",
) -> AnthropicProvider:
    with patch("anthropic.AsyncAnthropic"):
        provider = AnthropicProvider(api_key=api_key, default_model=model)
    provider._client = MagicMock()
    return provider


def _build(provider: AnthropicProvider, reasoning_effort: str | None, **overrides: Any) -> dict[str, Any]:
    defaults: dict[str, Any] = dict(
        messages=[{"role": "user", "content": "hello"}],
        tools=None,
        model=None,
        max_tokens=4096,
        temperature=0.7,
        reasoning_effort=reasoning_effort,
        tool_choice=None,
        supports_caching=False,
    )
    defaults.update(overrides)
    return provider._build_kwargs(**defaults)


def _final_message_stub(text: str = "Hi") -> SimpleNamespace:
    return SimpleNamespace(
        content=[SimpleNamespace(type="text", text=text)],
        stop_reason="end_turn",
        usage=SimpleNamespace(
            input_tokens=3,
            output_tokens=2,
            cache_creation_input_tokens=None,
            cache_read_input_tokens=None,
        ),
    )


class _FakeAsyncStream:
    def __init__(self, chunks: list[SimpleNamespace]) -> None:
        self._chunks = chunks
        self._idx = 0
        self.get_final_message = AsyncMock(return_value=_final_message_stub())

    async def __anext__(self) -> SimpleNamespace:
        if self._idx >= len(self._chunks):
            raise StopAsyncIteration
        c = self._chunks[self._idx]
        self._idx += 1
        return c

    def __aiter__(self) -> _FakeAsyncStream:
        return self

    async def __aenter__(self) -> _FakeAsyncStream:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        pass


class _ConsumingFakeAsyncStream:
    def __init__(
        self,
        chunks: list[SimpleNamespace],
        per_chunk_delay: float,
    ) -> None:
        self._chunks = chunks
        self._idx = 0
        self._delay = per_chunk_delay

    async def __anext__(self) -> SimpleNamespace:
        if self._idx >= len(self._chunks):
            raise StopAsyncIteration
        c = self._chunks[self._idx]
        self._idx += 1
        await asyncio.sleep(self._delay)
        return c

    def __aiter__(self) -> _ConsumingFakeAsyncStream:
        return self

    async def get_final_message(self) -> SimpleNamespace:
        async for _ in self:
            pass
        return _final_message_stub("ok")

    async def __aenter__(self) -> _ConsumingFakeAsyncStream:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        pass


# --- Long-request streaming fallback ---


def test_is_streaming_required_error_matches_value_error() -> None:
    assert AnthropicProvider._is_streaming_required_error(
        ValueError(_LONG_REQUEST_MESSAGE)
    ) is True


def test_is_streaming_required_error_ignores_other_value_errors() -> None:
    assert AnthropicProvider._is_streaming_required_error(
        ValueError("something else went wrong")
    ) is False


def test_is_streaming_required_error_ignores_other_exception_types() -> None:
    assert AnthropicProvider._is_streaming_required_error(
        RuntimeError(_LONG_REQUEST_MESSAGE)
    ) is False


@pytest.mark.asyncio
async def test_chat_falls_back_to_stream_on_long_request_error() -> None:
    provider = _make_mock_provider(api_key="test-key")
    provider._client.messages.create = AsyncMock(
        side_effect=ValueError(_LONG_REQUEST_MESSAGE)
    )

    expected = LLMResponse(content="streamed result", finish_reason="stop")
    captured: dict[str, Any] = {}

    async def _fake_chat_stream(**kwargs: Any) -> LLMResponse:
        captured.update(kwargs)
        return expected

    provider.chat_stream = _fake_chat_stream  # type: ignore[method-assign]

    result = await provider.chat(
        messages=[{"role": "user", "content": "hi"}],
        max_tokens=64_000,
        temperature=0.5,
        reasoning_effort="high",
        tool_choice="auto",
    )

    assert result is expected
    assert captured["messages"] == [{"role": "user", "content": "hi"}]
    assert captured["max_tokens"] == 64_000
    assert captured["temperature"] == 0.5
    assert captured["reasoning_effort"] == "high"
    assert captured["tool_choice"] == "auto"
    assert "on_content_delta" not in captured


@pytest.mark.asyncio
async def test_chat_does_not_fall_back_on_unrelated_value_error() -> None:
    provider = _make_mock_provider(api_key="test-key")
    provider._client.messages.create = AsyncMock(
        side_effect=ValueError("some other validation failure")
    )

    called = False

    async def _should_not_be_called(**_kwargs: Any) -> LLMResponse:
        nonlocal called
        called = True
        return LLMResponse(content="x", finish_reason="stop")

    provider.chat_stream = _should_not_be_called  # type: ignore[method-assign]

    result = await provider.chat(messages=[{"role": "user", "content": "hi"}])

    assert called is False
    assert result.finish_reason == "error" or "Error" in (result.content or "")


# --- Consecutive message merging ---


class TestMergeConsecutive:

    def test_alternation_consecutive_and_trailing_assistant(self):
        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "bye"},
        ])
        assert len(result) == 3
        assert [m["role"] for m in result] == ["user", "assistant", "user"]

        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "a"},
            {"role": "user", "content": "b"},
            {"role": "assistant", "content": "reply"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"

        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "hello"

        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "a"},
            {"role": "user", "content": "ok"},
            {"role": "assistant", "content": "b"},
            {"role": "assistant", "content": "c"},
        ])
        assert len(result) == 3
        assert result[-1]["role"] == "user"
        assert result[-1]["content"] == "ok"

        assert AnthropicProvider._merge_consecutive([]) == []
        single = AnthropicProvider._merge_consecutive([{"role": "user", "content": "hi"}])
        assert len(single) == 1

    def test_assistant_only_and_leading_assistant_rules(self):
        result = AnthropicProvider._merge_consecutive([{"role": "assistant", "content": "hi"}])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "hi"

        result = AnthropicProvider._merge_consecutive([
            {"role": "assistant", "content": "a"},
            {"role": "assistant", "content": "b"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == [
            {"type": "text", "text": "a"},
            {"type": "text", "text": "b"},
        ]

        result = AnthropicProvider._merge_consecutive([
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "let me search"},
                    {"type": "tool_use", "id": "t1", "name": "search", "input": {}},
                ],
            }
        ])
        assert result == []

        result = AnthropicProvider._merge_consecutive([
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "ok"},
            {"role": "assistant", "content": "reply"},
        ])
        assert [m["role"] for m in result] == ["user", "assistant", "user"]
        assert result[0]["content"] == "(conversation continued)"
        assert result[1]["content"] == "hi"
        assert result[2]["content"] == "ok"

        result = AnthropicProvider._merge_consecutive([
            {
                "role": "assistant",
                "content": [
                    {"type": "tool_use", "id": "t1", "name": "search", "input": {}},
                ],
            },
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": "ok"},
                ],
            },
        ])
        assert [m["role"] for m in result] == ["assistant", "user"]


# --- Streaming idle timeouts and delta callbacks ---


@pytest.mark.asyncio
async def test_chat_stream_without_callback_survives_long_active_stream(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.09")
    provider = _make_mock_provider()

    chunks = [
        SimpleNamespace(
            type="content_block_delta",
            delta=SimpleNamespace(type="text_delta", text="a"),
        )
        for _ in range(4)
    ]
    fake = _ConsumingFakeAsyncStream(chunks, per_chunk_delay=0.03)
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    res = await provider.chat_stream(
        messages=[{"role": "user", "content": "hello"}],
    )

    assert res.finish_reason != "error", (
        f"active stream was killed by total-timeout misuse: {res.content}"
    )
    assert res.content == "ok"


@pytest.mark.asyncio
async def test_chat_stream_without_callback_still_enforces_idle_timeout(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.02")
    provider = _make_mock_provider()

    class _StalledStream(_FakeAsyncStream):
        async def __anext__(self) -> SimpleNamespace:
            await asyncio.sleep(3600)
            raise StopAsyncIteration

    fake = _StalledStream([])
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    res = await provider.chat_stream(
        messages=[{"role": "user", "content": "hello"}],
    )

    assert res.finish_reason == "error"
    assert res.error_kind == "timeout"
    assert "stalled" in (res.content or "")


@pytest.mark.asyncio
async def test_chat_stream_calls_on_content_delta_only_for_text_delta() -> None:
    provider = _make_mock_provider()

    chunks = [
        SimpleNamespace(
            type="content_block_delta",
            delta=SimpleNamespace(type="thinking_delta", thinking="think"),
        ),
        SimpleNamespace(
            type="content_block_delta",
            delta=SimpleNamespace(type="text_delta", text="Hi"),
        ),
    ]
    fake = _FakeAsyncStream(chunks)
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    out: list[str] = []

    async def on_delta(s: str) -> None:
        out.append(s)

    await provider.chat_stream(
        messages=[{"role": "user", "content": "hello"}],
        on_content_delta=on_delta,
        on_thinking_delta=None,
    )

    assert out == ["Hi"]
    fake.get_final_message.assert_awaited_once()


@pytest.mark.asyncio
async def test_chat_stream_invokes_on_thinking_delta_for_thinking_delta() -> None:
    provider = _make_mock_provider()

    chunks = [
        SimpleNamespace(
            type="content_block_delta",
            delta=SimpleNamespace(type="thinking_delta", thinking="a"),
        ),
        SimpleNamespace(
            type="content_block_delta",
            delta=SimpleNamespace(type="thinking_delta", thinking="b"),
        ),
        SimpleNamespace(
            type="content_block_delta",
            delta=SimpleNamespace(type="text_delta", text="X"),
        ),
    ]
    fake = _FakeAsyncStream(chunks)
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    thinking_parts: list[str] = []
    text_parts: list[str] = []

    async def on_thinking(s: str) -> None:
        thinking_parts.append(s)

    async def on_text(s: str) -> None:
        text_parts.append(s)

    await provider.chat_stream(
        messages=[{"role": "user", "content": "hello"}],
        on_content_delta=on_text,
        on_thinking_delta=on_thinking,
    )

    assert thinking_parts == ["a", "b"]
    assert text_parts == ["X"]


@pytest.mark.asyncio
async def test_chat_stream_invokes_tool_call_delta_for_input_json_delta() -> None:
    provider = _make_mock_provider()

    chunks = [
        SimpleNamespace(
            type="content_block_start",
            index=1,
            content_block=SimpleNamespace(
                type="tool_use",
                id="toolu_1",
                name="write_file",
            ),
        ),
        SimpleNamespace(
            type="content_block_delta",
            index=1,
            delta=SimpleNamespace(
                type="input_json_delta",
                partial_json='{"path":"notes.md","content":"',
            ),
        ),
        SimpleNamespace(
            type="content_block_delta",
            index=1,
            delta=SimpleNamespace(type="input_json_delta", partial_json="line\\n"),
        ),
    ]
    fake = _FakeAsyncStream(chunks)
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    deltas: list[dict] = []

    async def on_tool_delta(delta: dict) -> None:
        deltas.append(delta)

    await provider.chat_stream(
        messages=[{"role": "user", "content": "write"}],
        on_tool_call_delta=on_tool_delta,
    )

    assert deltas == [
        {
            "index": 1,
            "call_id": "toolu_1",
            "name": "write_file",
            "arguments_delta": "",
        },
        {
            "index": 1,
            "call_id": "toolu_1",
            "name": "write_file",
            "arguments_delta": '{"path":"notes.md","content":"',
        },
        {
            "index": 1,
            "call_id": "toolu_1",
            "name": "write_file",
            "arguments_delta": "line\\n",
        },
    ]
    fake.get_final_message.assert_awaited_once()


@pytest.mark.asyncio
async def test_chat_stream_rejects_eof_without_stop_reason() -> None:
    provider = _make_mock_provider()
    partial = _final_message_stub("partial summary")
    partial.stop_reason = None
    fake = _FakeAsyncStream([])
    fake.get_final_message = AsyncMock(return_value=partial)
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    result = await provider.chat_stream(messages=[{"role": "user", "content": "summarize"}])

    assert result.finish_reason == "error"
    assert result.error_kind == "connection"
    stream_cm.__aexit__.assert_awaited_once()


@pytest.mark.asyncio
async def test_chat_stream_without_callback_still_finalizes() -> None:
    provider = _make_mock_provider()

    fake = _FakeAsyncStream([])
    fake.get_final_message = AsyncMock(return_value=_final_message_stub("ok"))
    stream_cm = MagicMock()
    stream_cm.__aenter__ = AsyncMock(return_value=fake)
    stream_cm.__aexit__ = AsyncMock(return_value=None)
    provider._client.messages.stream = MagicMock(return_value=stream_cm)

    res = await provider.chat_stream(
        messages=[{"role": "user", "content": "hello"}],
        on_content_delta=None,
    )
    assert res.content == "ok"
    fake.get_final_message.assert_awaited_once()


# --- Thinking and effort controls ---


def test_legacy_claude_thinking_and_budget_controls() -> None:
    kw_adaptive = _build(_make_mock_provider(), "adaptive")
    assert kw_adaptive["thinking"] == {"type": "adaptive"}
    assert kw_adaptive["temperature"] == 1.0

    kw_adaptive_tokens = _build(_make_mock_provider(), "adaptive", max_tokens=2048)
    assert kw_adaptive_tokens["max_tokens"] == 2048

    for max_tokens in (4096, 16_384):
        for effort in ("high", "xhigh", "max"):
            kw = _build(_make_mock_provider("claude-opus-4-5"), effort, max_tokens=max_tokens)
            assert kw["thinking"] == {"type": "enabled", "budget_tokens": max(8192, max_tokens)}
            assert kw["max_tokens"] >= kw["thinking"]["budget_tokens"] + 4096

    for model in ("claude-sonnet-4-6", "claude-haiku-4-5"):
        kw_low = _build(_make_mock_provider(model), "low")
        assert kw_low["thinking"] == {"type": "enabled", "budget_tokens": 1024}, f"model={model}"

    for effort in (None, "", "none"):
        kw_off = _build(_make_mock_provider(), effort)
        assert "thinking" not in kw_off, f"effort={effort!r}"
        assert kw_off["temperature"] == 0.7, f"effort={effort!r}"


def test_adaptive_family_models_temperature_and_effort() -> None:
    for model in ("claude-opus-4-7", "claude-opus-4-8", "claude-fable-5", "claude-sonnet-5"):
        kw = _build(_make_mock_provider(model), "adaptive")
        assert "temperature" not in kw, f"adaptive model={model}"
        assert kw["thinking"] == {"type": "adaptive"}, f"adaptive model={model}"

    for model in (
        "claude-opus-4-7",
        "claude-opus-4-8",
        "claude-fable-5",
        "anthropic/claude-haiku-5-5",
        "claude-sonnet-5",
    ):
        kw = _build(_make_mock_provider(model), "high", max_tokens=4096)
        assert "temperature" not in kw, f"high model={model}"
        assert kw["thinking"] == {"type": "adaptive"}, f"high model={model}"
        assert kw["output_config"] == {"effort": "high"}, f"high model={model}"
        assert kw["max_tokens"] == 4096, f"high model={model}"

    for model in ("claude-opus-4-7", "claude-opus-4-8", "claude-fable-5"):
        kw = _build(_make_mock_provider(model), None)
        assert "temperature" not in kw, f"unset model={model}"
        if model == "claude-opus-4-7":
            assert "thinking" not in kw


@pytest.mark.parametrize(("model", "thinking", "output_config"), [
    ("anthropic/claude-sonnet-5", "disabled", None),
    ("claude-haiku-5-5", "disabled", None),
    ("claude-sonnet-5-5", "between_tools", None),
    ("claude-sonnet-5-6", "adaptive", {"effort": "low"}),
    ("claude-opus-5-5", "adaptive", {"effort": "low"}),
    ("claude-opus-5-6", "adaptive", {"effort": "low"}),
    ("claude-fable-5-2", "adaptive", {"effort": "low"}),
    ("claude-mythos-5-1", "adaptive", {"effort": "low"}),
])
def test_none_uses_supported_thinking_mode(model, thinking, output_config) -> None:
    kw = _build(_make_mock_provider(model), "none")
    assert "temperature" not in kw
    assert kw["thinking"] == {"type": thinking}
    if output_config is None:
        assert "output_config" not in kw
    else:
        assert kw["output_config"] == output_config


def test_opus_5_thinking_and_effort_controls() -> None:
    for reasoning_effort in (None, "none", "adaptive", "low", "medium", "high", "xhigh", "max"):
        kw = _build(_make_mock_provider("claude-opus-5"), reasoning_effort)
        assert "temperature" not in kw, f"effort={reasoning_effort!r}"

    kw_none = _build(_make_mock_provider("claude-opus-5"), "none")
    assert kw_none["thinking"] == {"type": "disabled"}
    assert "output_config" not in kw_none

    kw_unset = _build(_make_mock_provider("claude-opus-5"), None)
    assert "thinking" not in kw_unset
    assert "output_config" not in kw_unset

    for reasoning_effort in ("low", "medium", "high", "xhigh", "max"):
        kw = _build(_make_mock_provider("claude-opus-5"), reasoning_effort, max_tokens=4096)
        assert kw["thinking"] == {"type": "adaptive"}, f"effort={reasoning_effort}"
        assert kw["output_config"] == {"effort": reasoning_effort}, f"effort={reasoning_effort}"
        assert kw["max_tokens"] == 4096, f"effort={reasoning_effort}"


def test_dated_and_preview_model_capability_resolution() -> None:
    kw_mythos = _build(_make_mock_provider("claude-mythos-preview"), "high", max_tokens=4096)
    assert "temperature" not in kw_mythos
    assert kw_mythos["thinking"] == {"type": "enabled", "budget_tokens": 8192}
    assert "output_config" not in kw_mythos

    kw_opus5_dated = _build(_make_mock_provider("claude-opus-5-20260724"), "medium")
    assert "temperature" not in kw_opus5_dated
    assert kw_opus5_dated["thinking"] == {"type": "adaptive"}
    assert kw_opus5_dated["output_config"] == {"effort": "medium"}

    kw_opus4_dated = _build(_make_mock_provider("claude-opus-4-20250514"), "high")
    assert kw_opus4_dated["temperature"] == 1.0
    assert kw_opus4_dated["thinking"] == {"type": "enabled", "budget_tokens": 8192}
    assert "output_config" not in kw_opus4_dated


def test_replay_signed_thinking() -> None:
    block = {"type": "thinking", "thinking": "plan", "signature": "sig"}
    for model, effort, thinking in (
        ("claude-haiku-5-5", None, "adaptive"),
        ("claude-haiku-5-5", "none", "disabled"),
        ("claude-sonnet-5-5", "none", "between_tools"),
        ("claude-opus-5-6", "none", "adaptive"),
    ):
        provider = _make_mock_provider(model)
        provider.extra_headers = {"Anthropic-Beta": "existing"}
        messages = [
            {"role": "assistant", "content": "answer", "thinking_blocks": [block]},
            {"role": "user", "content": "next"},
        ]
        kw = _build(provider, effort, messages=messages)
        content = next(m["content"] for m in kw["messages"] if m["role"] == "assistant")
        if thinking == "adaptive":
            assert content[0] == block
            assert kw["thinking"] == {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}}
            assert kw["extra_headers"]["Anthropic-Beta"] == "existing,thinking-binding-controls-2026-08-01"
        else:
            assert content == [{"type": "text", "text": "answer"}]
            assert kw["extra_headers"] == {"Anthropic-Beta": "existing"}
            assert kw["thinking"] == {"type": thinking}


@pytest.mark.parametrize("model", ["MiniMax-M4", "MiniMax-Internal-Model", "MiniMax-M3.1-Flash"])
@pytest.mark.parametrize(("effort", "expected"), [("none", "low"), ("high", "high"), ("max", "max")])
def test_minimax_fixed_thinking_uses_effort_without_changing_output_limit(model, effort, expected):
    with patch("anthropic.AsyncAnthropic"):
        provider = AnthropicProvider(api_key="test", default_model=model, provider_name="minimax_anthropic")
    kwargs = _build(provider, effort, max_tokens=2048)
    assert kwargs["output_config"] == {"effort": expected}
    assert "thinking" not in kwargs
    assert kwargs["max_tokens"] == 2048
    assert "output_config" not in _build(provider, None)


# --- Tool result blocks and tool ID sanitization ---


def test_tool_result_block_and_content_coercion():
    list_block = AnthropicProvider._tool_result_block({
        "role": "tool",
        "tool_call_id": "call_1",
        "content": [
            {
                "type": "image_url",
                "image_url": {"url": "data:image/png;base64,AAAA"},
                "_meta": {"path": "/tmp/x.png"},
            },
            {"type": "text", "text": "(Image file: /tmp/x.png)"},
        ],
    })
    assert list_block["type"] == "tool_result"
    assert list_block["tool_use_id"] == "call_1"
    content = list_block["content"]
    assert isinstance(content, list)
    assert content[0] == {
        "type": "image",
        "source": {
            "type": "base64",
            "media_type": "image/png",
            "data": "AAAA",
        },
    }
    assert content[1] == {"type": "text", "text": "(Image file: /tmp/x.png)"}

    str_block = AnthropicProvider._tool_result_block({
        "role": "tool",
        "tool_call_id": "call_2",
        "content": "plain tool output",
    })
    assert str_block["type"] == "tool_result"
    assert str_block["tool_use_id"] == "call_2"
    assert str_block["content"] == "plain tool output"

    user_dict = AnthropicProvider._convert_user_content([
        {"foo": "bar"},
        {"type": "text", "text": "ok"},
    ])
    assert user_dict[0] == {"type": "text", "text": '{"foo": "bar"}'}
    assert user_dict[1] == {"type": "text", "text": "ok"}

    user_mixed = AnthropicProvider._convert_user_content([
        42,
        {"key": "val"},
    ])
    assert user_mixed[0] == {"type": "text", "text": "42"}
    assert user_mixed[1] == {"type": "text", "text": '{"key": "val"}'}

    assistant_blocks = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": [{"answer": "ok", "count": 2}],
    })
    assert assistant_blocks == [{"type": "text", "text": '{"answer": "ok", "count": 2}'}]

    repaired = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": None,
        "tool_calls": [{
            "id": "toolu_1",
            "function": {"name": "read_file", "arguments": '{path:"foo.txt"}'},
        }],
    })
    assert repaired[0]["type"] == "tool_use"
    assert repaired[0]["input"] == {"path": "foo.txt"}


def test_anthropic_tool_id_sanitization_and_collision_avoidance():
    blocks = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": None,
        "tool_calls": [{
            "id": "call_abc|rs.same",
            "function": {"name": "read_file", "arguments": "{}"},
        }],
    })
    result = AnthropicProvider._tool_result_block({
        "role": "tool",
        "tool_call_id": "call_abc|rs.same",
        "content": "ok",
    })
    tool_id = blocks[0]["id"]
    assert tool_id == result["tool_use_id"]
    assert tool_id != "call_abc|rs.same"
    assert all(ch.isalnum() or ch in "_-" for ch in tool_id)

    colliding = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {"id": "call.a", "function": {"name": "a", "arguments": "{}"}},
            {"id": "call|a", "function": {"name": "b", "arguments": "{}"}},
        ],
    })
    ids = [block["id"] for block in colliding if block["type"] == "tool_use"]
    assert len(ids) == len(set(ids)) == 2
    assert all(all(ch.isalnum() or ch in "_-" for ch in tid) for tid in ids)


def test_anthropic_duplicate_tool_id_remapping():
    provider = AnthropicProvider.__new__(AnthropicProvider)
    _system, messages = provider._convert_messages([
        {"role": "user", "content": "check both files"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "toolu_same",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"a.txt"}'},
                },
                {
                    "id": "toolu_same",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'},
                },
            ],
        },
        {"role": "tool", "tool_call_id": "toolu_same", "name": "read_file", "content": "a"},
        {"role": "tool", "tool_call_id": "toolu_same", "name": "read_file", "content": "b"},
    ])
    tool_uses = [
        block
        for block in messages[1]["content"]
        if isinstance(block, dict) and block.get("type") == "tool_use"
    ]
    tool_results = [
        block
        for block in messages[2]["content"]
        if isinstance(block, dict) and block.get("type") == "tool_result"
    ]
    tool_use_ids = [block["id"] for block in tool_uses]
    tool_result_ids = [block["tool_use_id"] for block in tool_results]

    assert len(tool_use_ids) == 2
    assert tool_use_ids[0] == "toolu_same"
    assert tool_use_ids[1] == "toolu_same__dedupe_2"
    assert tool_result_ids == tool_use_ids
    assert tool_uses[0]["input"] == {"path": "a.txt"}
    assert tool_uses[1]["input"] == {"path": "b.txt"}

    response = SimpleNamespace(
        content=[
            SimpleNamespace(
                type="tool_use",
                id="toolu_same",
                name="read_file",
                input={"path": "a.txt"},
            ),
            SimpleNamespace(
                type="tool_use",
                id="toolu_same",
                name="read_file",
                input={"path": "b.txt"},
            ),
        ],
        stop_reason="tool_use",
        usage=None,
    )
    parsed = AnthropicProvider._parse_response(response)
    assert len(parsed.tool_calls) == 2
    assert parsed.tool_calls[0].id == "toolu_same"
    assert parsed.tool_calls[0].arguments == {"path": "a.txt"}
    assert parsed.tool_calls[1].id != "toolu_same"
    assert parsed.tool_calls[1].id.startswith("toolu_")
    assert parsed.tool_calls[1].arguments == {"path": "b.txt"}
