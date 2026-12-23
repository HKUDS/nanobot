from __future__ import annotations

from unittest.mock import patch

import pytest

from nanobot.providers.anthropic_provider import AnthropicProvider


def _make_provider(model: str = "claude-sonnet-4-6") -> AnthropicProvider:
    with patch("anthropic.AsyncAnthropic"):
        return AnthropicProvider(api_key="sk-test", default_model=model)


def _build(provider: AnthropicProvider, reasoning_effort: str | None, **overrides):
    defaults = dict(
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


def test_legacy_claude_thinking_and_budget_controls() -> None:
    kw_adaptive = _build(_make_provider(), "adaptive")
    assert kw_adaptive["thinking"] == {"type": "adaptive"}
    assert kw_adaptive["temperature"] == 1.0

    kw_adaptive_tokens = _build(_make_provider(), "adaptive", max_tokens=2048)
    assert kw_adaptive_tokens["max_tokens"] == 2048

    for max_tokens in (4096, 16_384):
        for effort in ("high", "xhigh", "max"):
            kw = _build(_make_provider("claude-opus-4-5"), effort, max_tokens=max_tokens)
            assert kw["thinking"] == {"type": "enabled", "budget_tokens": max(8192, max_tokens)}
            assert kw["max_tokens"] >= kw["thinking"]["budget_tokens"] + 4096

    for model in ("claude-sonnet-4-6", "claude-haiku-4-5"):
        kw_low = _build(_make_provider(model), "low")
        assert kw_low["thinking"] == {"type": "enabled", "budget_tokens": 1024}, f"model={model}"

    for effort in (None, "", "none"):
        kw_off = _build(_make_provider(), effort)
        assert "thinking" not in kw_off, f"effort={effort!r}"
        assert kw_off["temperature"] == 0.7, f"effort={effort!r}"


def test_adaptive_family_models_temperature_and_effort() -> None:
    for model in ("claude-opus-4-7", "claude-opus-4-8", "claude-fable-5", "claude-sonnet-5"):
        kw = _build(_make_provider(model), "adaptive")
        assert "temperature" not in kw, f"adaptive model={model}"
        assert kw["thinking"] == {"type": "adaptive"}, f"adaptive model={model}"

    for model in (
        "claude-opus-4-7",
        "claude-opus-4-8",
        "claude-fable-5",
        "anthropic/claude-haiku-5-5",
        "claude-sonnet-5",
    ):
        kw = _build(_make_provider(model), "high", max_tokens=4096)
        assert "temperature" not in kw, f"high model={model}"
        assert kw["thinking"] == {"type": "adaptive"}, f"high model={model}"
        assert kw["output_config"] == {"effort": "high"}, f"high model={model}"
        assert kw["max_tokens"] == 4096, f"high model={model}"

    for model in ("claude-opus-4-7", "claude-opus-4-8", "claude-fable-5"):
        kw = _build(_make_provider(model), None)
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
    kw = _build(_make_provider(model), "none")
    assert "temperature" not in kw
    assert kw["thinking"] == {"type": thinking}
    if output_config is None:
        assert "output_config" not in kw
    else:
        assert kw["output_config"] == output_config


def test_opus_5_thinking_and_effort_controls() -> None:
    for reasoning_effort in (None, "none", "adaptive", "low", "medium", "high", "xhigh", "max"):
        kw = _build(_make_provider("claude-opus-5"), reasoning_effort)
        assert "temperature" not in kw, f"effort={reasoning_effort!r}"

    kw_none = _build(_make_provider("claude-opus-5"), "none")
    assert kw_none["thinking"] == {"type": "disabled"}
    assert "output_config" not in kw_none

    kw_unset = _build(_make_provider("claude-opus-5"), None)
    assert "thinking" not in kw_unset
    assert "output_config" not in kw_unset

    for reasoning_effort in ("low", "medium", "high", "xhigh", "max"):
        kw = _build(_make_provider("claude-opus-5"), reasoning_effort, max_tokens=4096)
        assert kw["thinking"] == {"type": "adaptive"}, f"effort={reasoning_effort}"
        assert kw["output_config"] == {"effort": reasoning_effort}, f"effort={reasoning_effort}"
        assert kw["max_tokens"] == 4096, f"effort={reasoning_effort}"


def test_dated_and_preview_model_capability_resolution() -> None:
    kw_mythos = _build(_make_provider("claude-mythos-preview"), "high", max_tokens=4096)
    assert "temperature" not in kw_mythos
    assert kw_mythos["thinking"] == {"type": "enabled", "budget_tokens": 8192}
    assert "output_config" not in kw_mythos

    kw_opus5_dated = _build(_make_provider("claude-opus-5-20260724"), "medium")
    assert "temperature" not in kw_opus5_dated
    assert kw_opus5_dated["thinking"] == {"type": "adaptive"}
    assert kw_opus5_dated["output_config"] == {"effort": "medium"}

    kw_opus4_dated = _build(_make_provider("claude-opus-4-20250514"), "high")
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
        provider = _make_provider(model)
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
