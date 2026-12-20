from __future__ import annotations

import pytest
from pydantic import ValidationError

from nanobot.config.schema import Config, ProviderConfig, ProvidersConfig
from nanobot.providers.factory import provider_signature
from nanobot.providers.registry import create_dynamic_spec


class TestCustomProviderThinkingStyle:

    def test_dynamic_spec_thinking_style_defaults_and_variants(self) -> None:
        assert create_dynamic_spec("custom").thinking_style == ""
        for style in ("thinking_type", "enable_thinking", "reasoning_split"):
            assert create_dynamic_spec("custom", thinking_style=style).thinking_style == style

    def test_provider_config_thinking_style_parsing_and_validation(self) -> None:
        assert ProviderConfig().thinking_style is None
        assert ProviderConfig.model_validate({"thinkingStyle": "thinking_type"}).thinking_style == "thinking_type"

        pc = ProvidersConfig.model_validate({
            "custom": {
                "apiKey": "sk-test",
                "apiBase": "https://example.com/v1",
                "thinkingStyle": "enable_thinking",
            }
        })
        assert pc.custom.thinking_style == "enable_thinking"

        # Invalid thinking_style must raise a ValidationError listing the valid options.
        with pytest.raises(ValidationError) as exc_info:
            ProviderConfig.model_validate({"thinkingStyle": "thinking_typ"})
        message = str(exc_info.value)
        assert "Invalid thinking_style" in message
        assert "thinking_type" in message
        assert "enable_thinking" in message
        assert "reasoning_split" in message

    def test_provider_signature_tracks_dynamic_primary_and_fallback_thinking_style(self) -> None:
        primary_before = Config.model_validate(
            {
                "agents": {"defaults": {"modelPreset": "primary"}},
                "modelPresets": {
                    "primary": {"model": "tenant-model", "provider": "tenant"},
                },
                "providers": {
                    "tenant": {
                        "apiBase": "https://example.com/v1",
                        "thinkingStyle": "thinking_type",
                    },
                },
            }
        )
        primary_after = primary_before.model_copy(deep=True)
        primary_after.providers.model_extra["tenant"].thinking_style = "enable_thinking"
        assert provider_signature(primary_before) != provider_signature(primary_after)

        fallback_before = Config.model_validate(
            {
                "agents": {
                    "defaults": {
                        "modelPreset": "primary",
                        "fallbackModels": ["fallback"],
                    }
                },
                "modelPresets": {
                    "primary": {"model": "openai/gpt-4.1", "provider": "openai"},
                    "fallback": {"model": "tenant-model", "provider": "tenant"},
                },
                "providers": {
                    "openai": {"apiKey": "sk-openai"},
                    "tenant": {
                        "apiBase": "https://example.com/v1",
                        "thinkingStyle": "thinking_type",
                    },
                },
            }
        )
        fallback_after = fallback_before.model_copy(deep=True)
        fallback_after.providers.model_extra["tenant"].thinking_style = "enable_thinking"
        assert provider_signature(fallback_before) != provider_signature(fallback_after)
