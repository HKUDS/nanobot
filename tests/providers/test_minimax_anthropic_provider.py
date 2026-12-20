from nanobot.config.schema import ProvidersConfig
from nanobot.providers.registry import PROVIDERS


def test_minimax_anthropic_config_field_exists():
    config = ProvidersConfig()
    assert hasattr(config, "minimax_anthropic")


def test_minimax_anthropic_provider_in_registry():
    specs = {s.name: s for s in PROVIDERS}
    assert "minimax_anthropic" in specs

    minimax_anthropic = specs["minimax_anthropic"]
    assert minimax_anthropic.env_key == "MINIMAX_API_KEY"
    assert minimax_anthropic.backend == "anthropic"
    assert minimax_anthropic.default_api_base == "https://api.minimax.io/anthropic"


def test_minimax_internal_model_uses_responses_only_on_official_mainland_endpoint():
    spec = next(s for s in PROVIDERS if s.name == "minimax")
    base = "https://api.minimax.cn/v1"
    api = spec.default_model_api("MiniMax-Internal-Model", api_base=base)
    assert api.preferred_api == "responses"
    assert api.supported_apis == ("responses",)
    assert spec.default_model_api("MiniMax-M4", api_base=base).preferred_api == "chat_completions"
    proxy = "https://gateway.example/v1"
    assert spec.default_model_api("MiniMax-Internal-Model", api_base=proxy).preferred_api == "chat_completions"
