"""Tests for Xiaomi MiMo thinking-mode toggle via reasoning_effort.

The hosted Xiaomi MiMo API (api.xiaomimimo.com) accepts
``{"thinking": {"type": "enabled"|"disabled"}}`` in the request body
to toggle reasoning. Source: https://platform.xiaomimimo.com/docs/en-US/api/chat/openai-api

The thinking_type style already exists in _THINKING_STYLE_MAP and
produces exactly this shape, so MiMo just needs to opt in via its
ProviderSpec.thinking_style.

Default thinking behavior per Xiaomi docs:
  - mimo-v2-flash: disabled
  - mimo-v2.5-pro, mimo-v2.5, mimo-v2-pro, mimo-v2-omni: enabled

Without an explicit reasoning_effort, nanobot must not send the
thinking field so the provider default is preserved (issue #3585).
"""

from __future__ import annotations

from typing import Any

import pytest

from nanobot.config.schema import ProvidersConfig
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import PROVIDERS


def _mimo_spec():
    """Return the registered xiaomi_mimo ProviderSpec."""
    specs = {s.name: s for s in PROVIDERS}
    return specs["xiaomi_mimo"]


def _openrouter_spec():
    """Return the registered OpenRouter ProviderSpec."""
    specs = {s.name: s for s in PROVIDERS}
    return specs["openrouter"]


def _mimo_provider() -> OpenAICompatProvider:
    return OpenAICompatProvider(
        api_key="test-key",
        default_model="mimo-v2.5-pro",
        spec=_mimo_spec(),
    )


def _openrouter_provider(default_model: str) -> OpenAICompatProvider:
    """Provider configured as OpenRouter (gateway, no thinking_style on spec)."""
    return OpenAICompatProvider(
        api_key="sk-or-test",
        default_model=default_model,
        spec=_openrouter_spec(),
    )


def _simple_messages() -> list[dict[str, Any]]:
    return [{"role": "user", "content": "hello"}]


def test_xiaomi_mimo_and_openrouter_specs_and_config():
    config = ProvidersConfig()
    assert hasattr(config, "xiaomi_mimo")

    mimo = _mimo_spec()
    assert mimo.thinking_style == "thinking_type"
    assert mimo.backend == "openai_compat"
    assert mimo.default_api_base == "https://api.xiaomimimo.com/v1"

    openrouter = _openrouter_spec()
    assert openrouter.thinking_style == ""
    assert openrouter.gateway_reasoning_style == "reasoning_effort"


def test_mimo_direct_reasoning_effort_controls_thinking_body():
    """Verify explicit reasoning_effort toggles thinking and unset preserves provider default."""
    provider = _mimo_provider()

    for effort, expected_effort, expected_extra_body in (
        ("none", None, {"thinking": {"type": "disabled"}}),
        ("medium", "medium", {"thinking": {"type": "enabled"}}),
        ("low", "low", {"thinking": {"type": "enabled"}}),
        # When reasoning_effort is None, omit thinking so the provider default is preserved.
        (None, None, None),
    ):
        kwargs = provider._build_kwargs(
            messages=_simple_messages(),
            tools=None, model=None, max_tokens=100,
            temperature=0.7, reasoning_effort=effort, tool_choice=None,
        )
        if expected_effort is None:
            assert "reasoning_effort" not in kwargs, f"effort={effort}"
        else:
            assert kwargs.get("reasoning_effort") == expected_effort, f"effort={effort}"
        if expected_extra_body is None:
            assert "extra_body" not in kwargs, f"effort={effort}"
        else:
            assert kwargs["extra_body"] == expected_extra_body, f"effort={effort}"


@pytest.mark.parametrize("model", ["mimo-v2.5-pro", "mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"])
def test_openrouter_mimo_thinking_and_allowlist_routing(model):
    """OpenRouter routes MiMo as "xiaomi/mimo-v2.5-pro" and does NOT forward
    extra_body.thinking to upstream, so both the upstream-MiMo payload (#3845)
    and the OR-native `reasoning.effort` payload (#3851 follow-up) must be sent
    for allowlisted thinking models while non-thinking models omit extra_body.
    """
    provider = _openrouter_provider(f"xiaomi/{model}")

    kwargs_none = provider._build_kwargs(
        messages=_simple_messages(),
        tools=None, model=None, max_tokens=100,
        temperature=0.7, reasoning_effort="none", tool_choice=None,
    )
    assert "reasoning_effort" not in kwargs_none
    assert kwargs_none["extra_body"] == {
        "thinking": {"type": "disabled"},
        "reasoning": {"effort": "none"},
    }

    kwargs_medium = provider._build_kwargs(
        messages=_simple_messages(),
        tools=None, model=None, max_tokens=100,
        temperature=0.7, reasoning_effort="medium", tool_choice=None,
    )
    assert kwargs_medium.get("reasoning_effort") == "medium"
    assert kwargs_medium["extra_body"] == {
        "thinking": {"type": "enabled"},
        "reasoning": {"effort": "medium"},
    }

    for model in ("mimo-v2.5-pro", "moonshotai/kimi-k2.5"):
        kwargs = _openrouter_provider(model)._build_kwargs(
            messages=_simple_messages(),
            tools=None, model=None, max_tokens=100,
            temperature=0.7, reasoning_effort="none", tool_choice=None,
        )
        assert kwargs["extra_body"] == {
            "thinking": {"type": "disabled"},
            "reasoning": {"effort": "none"},
        }, f"allowlist model={model}"

    for model in ("xiaomi/mimo-v2-flash", "openai/gpt-4o"):
        kwargs = _openrouter_provider(model)._build_kwargs(
            messages=_simple_messages(),
            tools=None, model=None, max_tokens=100,
            temperature=0.7, reasoning_effort="none", tool_choice=None,
        )
        assert "extra_body" not in kwargs, f"non-thinking model={model}"


@pytest.mark.parametrize("effort", [None, "high", "none"])
def test_mimo_v26_default_thinking_controls_temperature(effort):
    kwargs = _mimo_provider()._build_kwargs(
        messages=_simple_messages(), tools=None, model="mimo-v2.6-pro", max_tokens=100,
        temperature=0.7, reasoning_effort=effort, tool_choice=None,
    )
    if effort == "none":
        assert kwargs["temperature"] == 0.7
    else:
        assert "temperature" not in kwargs
