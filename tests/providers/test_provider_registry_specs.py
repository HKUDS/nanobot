from __future__ import annotations

import json
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from openai import AsyncOpenAI
from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks

from nanobot.config.schema import Config, ProvidersConfig
from nanobot.providers.factory import make_provider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import PROVIDERS, ProviderSpec, find_by_name
from nanobot.providers.routing import resolve_provider_route
from nanobot.webui.settings_models import provider_models_payload, resolve_settings_provider

# --- AIMLAPI gateway ---


@pytest.mark.parametrize("api_base", [None, "https://proxy.example/v1"])
async def test_chat_preserves_upstream_model_id_with_custom_endpoint(api_base: str | None) -> None:
    config = Config.model_validate({
        "providers": {"aimlapiGateway": {"apiKey": "test-key", "apiBase": api_base}},
        "agents": {"defaults": {"provider": "aimlapi_gateway", "model": "aimlapi/dynamic-router"}},
    })
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert json.loads(request.content)["model"] == "aimlapi/dynamic-router"
        assert request.headers["Authorization"] == "Bearer test-key"
        assert "x-aimlapi-source" not in request.headers
        assert "x-aimlapi-partner-id" not in request.headers
        return httpx.Response(200, json={
            "id": "test", "object": "chat.completion", "created": 0, "model": "aimlapi/dynamic-router",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "OK"}}],
        })

    provider = make_provider(config)
    assert isinstance(provider, OpenAICompatProvider)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        provider._client = AsyncOpenAI(api_key="test-key", base_url=provider._effective_base, http_client=http)
        result = await provider.chat([{"role": "user", "content": "Hello"}])
        assert result.content == "OK"
    assert str(requests[0].url) == f"{api_base or 'https://api.aimlapi.com/v1'}/chat/completions"


def test_existing_aimlapi_custom_provider_remains_independent() -> None:
    config = Config.model_validate({
        "providers": {
            "aimlapi": {"apiBase": "https://api.aimlapi.com/v1", "apiKey": "legacy-key"},
            "aimlapiGateway": {"apiKey": "new-key"},
        },
        "agents": {"defaults": {"model": "aimlapi/openai/gpt-5"}},
    })
    route = resolve_provider_route(config, preset=config.resolve_preset())
    assert route.provider_name == "aimlapi"
    assert route.spec is not None and route.spec.is_named_custom
    assert route.spec.request_model_name(route.model) == "openai/gpt-5"
    assert resolve_settings_provider(config, "aimlapi")[0].is_named_custom
    assert not resolve_settings_provider(config, "aimlapi_gateway")[0].is_named_custom


def test_catalog_filters_non_chat_models_before_deduplication() -> None:
    config = Config.model_validate({"providers": {"aimlapiGateway": {"apiKey": "test-key"}}})

    def get(url: str, **kwargs: object) -> httpx.Response:
        assert url == "https://api.aimlapi.com/v1/models"
        return httpx.Response(200, json={"data": [
            {"id": "openai/gpt-5", "type": "openai/responses/submit"},
            {"id": "openai/gpt-5", "type": "openai/chat-completions", "info": {
                "name": "GPT-5", "contextLength": 400000, "outputMax": 128000,
            }},
            {"id": "flux/schnell", "type": "openai/image-generations"},
            {"id": "aimlapi/dynamic-router", "type": "openai/chat-completions"},
        ]}, request=httpx.Request("GET", url))

    payload = provider_models_payload(config, {"provider": ["aimlapi_gateway"]}, http_get=get)
    assert payload["status"] == "available"
    assert [item["id"] for item in payload["models"]] == ["openai/gpt-5", "aimlapi/dynamic-router"]
    assert payload["models"][0]["label"] == "GPT-5"
    assert payload["models"][0]["context_window"] == 400000
    assert payload["models"][0]["max_output_tokens"] == 128000


def test_custom_endpoint_accepts_standard_openai_model_catalog() -> None:
    config = Config.model_validate({"providers": {"aimlapiGateway": {
        "apiKey": "test-key", "apiBase": "https://proxy.example/v1",
    }}})

    def get(url: str, **kwargs: object) -> httpx.Response:
        assert url == "https://proxy.example/v1/models"
        return httpx.Response(200, json={"object": "list", "data": [
            {"id": "openai/gpt-5", "object": "model"},
            {"id": "flux/schnell", "type": "openai/image-generations"},
        ]}, request=httpx.Request("GET", url))

    payload = provider_models_payload(config, {"provider": ["aimlapi_gateway"]}, http_get=get)
    assert payload["status"] == "available"
    assert [item["id"] for item in payload["models"]] == ["openai/gpt-5"]


# --- Ant Ling ---


def test_ant_ling_config_field_exists() -> None:
    config = ProvidersConfig()

    assert hasattr(config, "ant_ling")


def test_ant_ling_provider_in_registry() -> None:
    specs = {spec.name: spec for spec in PROVIDERS}

    assert "ant_ling" in specs
    ant_ling = specs["ant_ling"]
    assert ant_ling.backend == "openai_compat"
    assert ant_ling.env_key == "ANT_LING_API_KEY"
    assert ant_ling.display_name == "Ant Ling"
    assert ant_ling.default_api_base == "https://api.ant-ling.com/v1"


def test_find_by_name_accepts_ant_ling_spellings() -> None:
    spec = find_by_name("ant_ling")

    assert spec is not None
    assert find_by_name("ant-ling") is spec
    assert find_by_name("antLing") is spec


def test_ant_ling_model_auto_matches_with_default_api_base() -> None:
    config = Config.model_validate({
        "providers": {
            "antLing": {
                "apiKey": "ling-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "Ling-2.6-flash",
            },
        },
    })

    assert config.get_provider_name("Ling-2.6-flash") == "ant_ling"
    assert config.get_api_key("Ling-2.6-flash") == "ling-key"
    assert config.get_api_base("Ling-2.6-flash") == "https://api.ant-ling.com/v1"


def test_ant_ling_preserves_official_model_name() -> None:
    spec = find_by_name("ant_ling")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="ling-key",
            default_model="Ling-2.6-flash",
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="Ling-2.6-flash",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )

    assert kwargs["model"] == "Ling-2.6-flash"


# --- Eden AI ---


def test_edenai_config_field_exists() -> None:
    assert hasattr(ProvidersConfig(), "edenai")


def test_edenai_registry_contract() -> None:
    specs = {spec.name: spec for spec in PROVIDERS}

    assert "edenai" in specs
    edenai = specs["edenai"]
    assert edenai.backend == "openai_compat"
    assert edenai.env_key == "EDENAI_API_KEY"
    assert edenai.display_name == "Eden AI"
    assert edenai.is_gateway is True
    assert edenai.detect_by_base_keyword == "edenai"
    assert edenai.default_api_base == "https://api.edenai.run/v3"
    assert edenai.strip_model_prefix is False
    assert edenai.gateway_reasoning_style == ""


def test_edenai_forced_provider_uses_default_api_base() -> None:
    config = Config.model_validate(
        {
            "providers": {"edenai": {"apiKey": "eden-key"}},
            "agents": {
                "defaults": {
                    "provider": "edenai",
                    "model": "anthropic/claude-sonnet-4-5",
                }
            },
        }
    )

    model = "anthropic/claude-sonnet-4-5"
    assert config.get_provider_name(model) == "edenai"
    assert config.get_api_key(model) == "eden-key"
    assert config.get_api_base(model) == "https://api.edenai.run/v3"


def test_edenai_preserves_model_id_and_reasoning_effort() -> None:
    spec = find_by_name("edenai")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="eden-key",
            default_model="anthropic/claude-sonnet-4-5",
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="anthropic/claude-sonnet-4-5",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort="medium",
        tool_choice=None,
    )

    assert kwargs["model"] == "anthropic/claude-sonnet-4-5"
    assert kwargs["reasoning_effort"] == "medium"
    assert "reasoning" not in kwargs.get("extra_body", {})


# --- LongCat ---


def test_longcat_config_field_exists():
    config = ProvidersConfig()
    assert hasattr(config, "longcat")


def test_longcat_provider_in_registry():
    longcat = find_by_name("longcat")
    assert longcat is not None
    assert longcat.name == "longcat"
    assert longcat.backend == "openai_compat"
    assert longcat.env_key == "LONGCAT_API_KEY"
    assert longcat.default_api_base == "https://api.longcat.chat/openai/v1"


# --- MiniMax Anthropic ---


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


# --- ModelScope ---


def test_modelscope_config_field_exists() -> None:
    config = ProvidersConfig()

    assert hasattr(config, "modelscope")


def test_modelscope_provider_in_registry() -> None:
    ms = find_by_name("modelscope")
    assert ms is not None
    assert ms.name == "modelscope"
    assert ms.backend == "openai_compat"
    assert ms.env_key == "MODELSCOPE_API_KEY"
    assert ms.display_name == "ModelScope"
    assert ms.is_gateway is True
    assert ms.default_api_base == "https://api-inference.modelscope.cn/v1"
    assert ms.strip_model_prefixes == ("modelscope",)
    assert ms.thinking_style == "enable_thinking"


def test_modelscope_forced_provider_uses_default_api_base() -> None:
    config = Config.model_validate(
        {
            "providers": {
                "modelscope": {
                    "apiKey": "ms-token",
                },
            },
            "agents": {
                "defaults": {
                    "model": "Qwen/Qwen3.5-35B-A3B",
                    "provider": "modelscope",
                },
            },
        }
    )

    assert config.get_provider_name("Qwen/Qwen3.5-35B-A3B") == "modelscope"
    assert config.get_api_key("Qwen/Qwen3.5-35B-A3B") == "ms-token"
    assert config.get_api_base("Qwen/Qwen3.5-35B-A3B") == "https://api-inference.modelscope.cn/v1"


def test_modelscope_keyword_matches_prefixed_model() -> None:
    config = Config.model_validate(
        {
            "providers": {
                "modelscope": {
                    "apiKey": "ms-token",
                },
            },
            "agents": {
                "defaults": {
                    "model": "modelscope/Qwen/Qwen3.5-35B-A3B",
                },
            },
        }
    )

    assert config.get_provider_name("modelscope/Qwen/Qwen3.5-35B-A3B") == "modelscope"
    assert config.get_api_key("modelscope/Qwen/Qwen3.5-35B-A3B") == "ms-token"


def test_modelscope_strips_prefix_in_request_model() -> None:
    spec = find_by_name("modelscope")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="ms-token",
            default_model="modelscope/Qwen/Qwen3.5-35B-A3B",
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="modelscope/Qwen/Qwen3.5-35B-A3B",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )

    assert kwargs["model"] == "Qwen/Qwen3.5-35B-A3B"
    assert kwargs["max_tokens"] == 1024
    assert "max_completion_tokens" not in kwargs


def test_modelscope_routes_unprefixed_models_when_configured() -> None:
    config = Config.model_validate(
        {
            "providers": {
                "modelscope": {
                    "apiKey": "ms-token",
                    "apiBase": "https://api-inference.modelscope.cn/v1",
                },
            },
            "agents": {
                "defaults": {
                    "model": "Qwen/Qwen3.5-35B-A3B",
                },
            },
        }
    )

    name = config.get_provider_name("Qwen/Qwen3.5-35B-A3B")
    assert name == "modelscope"


# --- Novita ---


def test_novita_config_field_exists() -> None:
    config = ProvidersConfig()

    assert hasattr(config, "novita")


def test_novita_provider_in_registry() -> None:
    novita = find_by_name("novita")
    assert novita is not None
    assert novita.name == "novita"
    assert novita.backend == "openai_compat"
    assert novita.env_key == "NOVITA_API_KEY"
    assert novita.display_name == "Novita AI"
    assert novita.is_gateway is True
    assert novita.detect_by_base_keyword == "novita"
    assert novita.default_api_base == "https://api.novita.ai/openai"
    assert novita.strip_model_prefix is False


def test_novita_forced_provider_uses_default_api_base() -> None:
    config = Config.model_validate({
        "providers": {
            "novita": {
                "apiKey": "novita-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "deepseek-v4-pro",
                "provider": "novita",
            },
        },
    })

    assert config.get_provider_name("deepseek-v4-pro") == "novita"
    assert config.get_api_key("deepseek-v4-pro") == "novita-key"
    assert config.get_api_base("deepseek-v4-pro") == "https://api.novita.ai/openai"


def test_novita_gateway_routes_unprefixed_models_when_configured() -> None:
    config = Config.model_validate({
        "providers": {
            "novita": {
                "apiKey": "novita-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "deepseek-v4-pro",
            },
        },
    })

    assert config.get_provider_name("deepseek-v4-pro") == "novita"
    assert config.get_api_key("deepseek-v4-pro") == "novita-key"
    assert config.get_api_base("deepseek-v4-pro") == "https://api.novita.ai/openai"


def test_novita_preserves_model_api_id() -> None:
    spec = find_by_name("novita")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="novita-key",
            default_model="deepseek-v4-pro",
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="deepseek-v4-pro",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )

    assert kwargs["model"] == "deepseek-v4-pro"
    assert kwargs["max_tokens"] == 1024
    assert "max_completion_tokens" not in kwargs


# --- OrcaRouter ---


def test_orcarouter_config_field_exists() -> None:
    config = ProvidersConfig()

    assert hasattr(config, "orcarouter")


def test_orcarouter_provider_in_registry() -> None:
    orcarouter = find_by_name("orcarouter")
    assert orcarouter is not None
    assert orcarouter.name == "orcarouter"
    assert orcarouter.backend == "openai_compat"
    assert orcarouter.env_key == "ORCAROUTER_API_KEY"
    assert orcarouter.display_name == "OrcaRouter"
    assert orcarouter.is_gateway is True
    assert orcarouter.detect_by_base_keyword == "orcarouter"
    assert orcarouter.default_api_base == "https://api.orcarouter.ai/v1"
    assert orcarouter.strip_model_prefix is False


def test_orcarouter_forced_provider_uses_default_api_base() -> None:
    config = Config.model_validate({
        "providers": {
            "orcarouter": {
                "apiKey": "sk-orca-test-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "deepseek/deepseek-chat",
                "provider": "orcarouter",
            },
        },
    })

    assert config.get_provider_name("deepseek/deepseek-chat") == "orcarouter"
    assert config.get_api_key("deepseek/deepseek-chat") == "sk-orca-test-key"
    assert config.get_api_base("deepseek/deepseek-chat") == "https://api.orcarouter.ai/v1"


def test_orcarouter_gateway_routes_auto_model_when_configured() -> None:
    config = Config.model_validate({
        "providers": {
            "orcarouter": {
                "apiKey": "sk-orca-test-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "orcarouter/auto",
            },
        },
    })

    assert config.get_provider_name("orcarouter/auto") == "orcarouter"
    assert config.get_api_key("orcarouter/auto") == "sk-orca-test-key"
    assert config.get_api_base("orcarouter/auto") == "https://api.orcarouter.ai/v1"


def test_legacy_custom_provider_named_orcarouter_keeps_prefix_stripping() -> None:
    config = Config.model_validate({
        "providers": {
            "orcarouter": {
                "apiKey": "legacy-test-key",
                "apiBase": "https://legacy-gateway.example/v1",
            },
        },
        "agents": {
            "defaults": {
                "model": "orcarouter/custom-model",
                "provider": "orcarouter",
            },
        },
    })

    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = make_provider(config)

    assert isinstance(provider, OpenAICompatProvider)
    assert provider.api_base == "https://legacy-gateway.example/v1"
    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="orcarouter/custom-model",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert kwargs["model"] == "custom-model"


def test_orcarouter_preserves_model_api_id() -> None:
    spec = find_by_name("orcarouter")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="sk-orca-test-key",
            default_model="anthropic/claude-sonnet-4.6",
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="anthropic/claude-sonnet-4.6",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )

    assert kwargs["model"] == "anthropic/claude-sonnet-4.6"
    assert kwargs["max_tokens"] == 1024
    assert "max_completion_tokens" not in kwargs


# --- Skywork ---


def test_skywork_config_field_exists() -> None:
    config = ProvidersConfig()

    assert hasattr(config, "skywork")


def test_skywork_provider_in_registry() -> None:
    skywork = find_by_name("skywork")
    assert skywork is not None
    assert skywork.name == "skywork"
    assert skywork.backend == "openai_compat"
    assert skywork.env_key == "SKYWORK_API_KEY"
    assert skywork.display_name == "Skywork"
    assert skywork.is_gateway is True
    assert skywork.detect_by_base_keyword == "apifree.ai"
    assert skywork.default_api_base == "https://api.apifree.ai/agent/v1"
    assert skywork.supports_max_completion_tokens is False


def test_skywork_model_auto_matches_with_default_api_base() -> None:
    config = Config.model_validate(
        {
            "providers": {
                "skywork": {
                    "apiKey": "sky-key",
                },
            },
            "agents": {
                "defaults": {
                    "model": "skywork-ai/skyclaw-v1",
                },
            },
        }
    )

    assert config.get_provider_name("skywork-ai/skyclaw-v1") == "skywork"
    assert config.get_api_key("skywork-ai/skyclaw-v1") == "sky-key"
    assert config.get_api_base("skywork-ai/skyclaw-v1") == "https://api.apifree.ai/agent/v1"


def test_skywork_preserves_model_id_and_uses_chat_completion_max_tokens() -> None:
    spec = find_by_name("skywork")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="sky-key",
            default_model="skywork-ai/skyclaw-v1",
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="skywork-ai/skyclaw-v1",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )

    assert kwargs["model"] == "skywork-ai/skyclaw-v1"
    assert kwargs["max_tokens"] == 1024
    assert "max_completion_tokens" not in kwargs


# --- Xiaomi MiMo thinking ---


def _mimo_spec():
    specs = {s.name: s for s in PROVIDERS}
    return specs["xiaomi_mimo"]


def _openrouter_spec():
    specs = {s.name: s for s in PROVIDERS}
    return specs["openrouter"]


def _mimo_provider() -> OpenAICompatProvider:
    return OpenAICompatProvider(
        api_key="test-key",
        default_model="mimo-v2.5-pro",
        spec=_mimo_spec(),
    )


def _openrouter_provider(default_model: str) -> OpenAICompatProvider:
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
    provider = _mimo_provider()

    for effort, expected_effort, expected_extra_body in (
        ("none", None, {"thinking": {"type": "disabled"}}),
        ("medium", "medium", {"thinking": {"type": "enabled"}}),
        ("low", "low", {"thinking": {"type": "enabled"}}),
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

    for allowlist_model in ("mimo-v2.5-pro", "moonshotai/kimi-k2.5"):
        kwargs = _openrouter_provider(allowlist_model)._build_kwargs(
            messages=_simple_messages(),
            tools=None, model=None, max_tokens=100,
            temperature=0.7, reasoning_effort="none", tool_choice=None,
        )
        assert kwargs["extra_body"] == {
            "thinking": {"type": "disabled"},
            "reasoning": {"effort": "none"},
        }, f"allowlist model={allowlist_model}"

    for non_thinking_model in ("xiaomi/mimo-v2-flash", "openai/gpt-4o"):
        kwargs = _openrouter_provider(non_thinking_model)._build_kwargs(
            messages=_simple_messages(),
            tools=None, model=None, max_tokens=100,
            temperature=0.7, reasoning_effort="none", tool_choice=None,
        )
        assert "extra_body" not in kwargs, f"non-thinking model={non_thinking_model}"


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


# --- StepFun reasoning-as-content ---


_STEPFUN_SPEC = ProviderSpec(
    name="stepfun",
    keywords=("stepfun", "step"),
    env_key="STEPFUN_API_KEY",
    request_apis=("chat_completions", "responses"),
    display_name="Step Fun",
    backend="openai_compat",
    default_api_base="https://api.stepfun.com/v1",
    reasoning_as_content=True,
)


def _make_stepfun_sdk_response(content, reasoning=None, reasoning_content=None) -> ChatCompletion:
    return ChatCompletion.model_validate({
        "id": "chatcmpl-stepfun",
        "object": "chat.completion",
        "created": 0,
        "model": "step-3.5-flash",
        "choices": [{
            "index": 0,
            "finish_reason": "stop",
            "message": {
                "role": "assistant",
                "content": content,
                "reasoning": reasoning,
                "reasoning_content": reasoning_content,
            },
        }],
    })


def _make_stepfun_sdk_chunk(
    reasoning_content=None, reasoning=None, content=None, finish=None,
) -> ChatCompletionChunk:
    return ChatCompletionChunk.model_validate({
        "id": "chatcmpl-stepfun",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "step-3.5-flash",
        "choices": [{
            "index": 0,
            "finish_reason": finish,
            "delta": {
                "content": content,
                "reasoning_content": reasoning_content,
                "reasoning": reasoning,
            },
        }],
    })


def test_parse_stepfun_reasoning_fallback_and_priority() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(spec=_STEPFUN_SPEC)

    dict_fallback = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "reasoning": "Let me think... The answer is 42.",
            },
            "finish_reason": "stop",
        }],
    })
    assert dict_fallback.content == "Let me think... The answer is 42."
    assert dict_fallback.reasoning_content == "Let me think... The answer is 42."

    dict_priority = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "reasoning": "informal thinking",
                "reasoning_content": "formal reasoning content",
            },
            "finish_reason": "stop",
        }],
    })
    assert dict_priority.content == "informal thinking"
    assert dict_priority.reasoning_content == "formal reasoning content"

    sdk_fallback = provider._parse(
        _make_stepfun_sdk_response(content=None, reasoning="After analysis: result is 4.")
    )
    assert sdk_fallback.content == "After analysis: result is 4."
    assert sdk_fallback.reasoning_content == "After analysis: result is 4."

    sdk_priority = provider._parse(
        _make_stepfun_sdk_response(
            content=None,
            reasoning="thinking process",
            reasoning_content="formal reasoning",
        )
    )
    assert sdk_priority.content == "thinking process"
    assert sdk_priority.reasoning_content == "formal reasoning"


def test_parse_non_stepfun_models_keep_reasoning_separate_from_content() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    normal = provider._parse({
        "choices": [{
            "message": {
                "content": "The answer is 42.",
                "reasoning_content": "Let me think step by step...",
            },
            "finish_reason": "stop",
        }],
    })
    assert normal.content == "The answer is 42."
    assert normal.reasoning_content == "Let me think step by step..."

    standard = provider._parse({
        "choices": [{
            "message": {"content": "Hello!"},
            "finish_reason": "stop",
        }],
    })
    assert standard.content == "Hello!"
    assert standard.reasoning_content is None

    dict_non_stepfun = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "reasoning": "internal thought process that should NOT be shown to user",
            },
            "finish_reason": "stop",
        }],
    })
    assert dict_non_stepfun.content is None
    assert (
        dict_non_stepfun.reasoning_content
        == "internal thought process that should NOT be shown to user"
    )

    sdk_non_stepfun = provider._parse(
        _make_stepfun_sdk_response(content=None, reasoning="internal monologue")
    )
    assert sdk_non_stepfun.content is None
    assert sdk_non_stepfun.reasoning_content == "internal monologue"


def test_parse_chunks_reasoning_fallback_and_precedence() -> None:
    dict_fallback = parse_chunks([
        {
            "choices": [{
                "finish_reason": None,
                "delta": {"content": None, "reasoning": "Thinking step 1... "},
            }],
        },
        {
            "choices": [{
                "finish_reason": None,
                "delta": {"content": None, "reasoning": "step 2."},
            }],
        },
        {
            "choices": [{
                "finish_reason": "stop",
                "delta": {"content": "final answer"},
            }],
        },
    ])
    assert dict_fallback.content == "final answer"
    assert dict_fallback.reasoning_content == "Thinking step 1... step 2."

    dict_precedence = parse_chunks([
        {
            "choices": [{
                "finish_reason": None,
                "delta": {
                    "content": None,
                    "reasoning_content": "formal: ",
                    "reasoning": "informal: ",
                },
            }],
        },
        {
            "choices": [{
                "finish_reason": "stop",
                "delta": {"content": "result"},
            }],
        },
    ])
    assert dict_precedence.reasoning_content == "formal: "

    sdk_fallback = parse_chunks([
        _make_stepfun_sdk_chunk(reasoning="Thinking... ", content=None, finish=None),
        _make_stepfun_sdk_chunk(reasoning=None, content="answer", finish="stop"),
    ])
    assert sdk_fallback.content == "answer"
    assert sdk_fallback.reasoning_content == "Thinking... "

    sdk_precedence = parse_chunks([
        _make_stepfun_sdk_chunk(reasoning_content="formal: ", reasoning="informal: ", content=None),
        _make_stepfun_sdk_chunk(reasoning_content=None, reasoning=None, content="result", finish="stop"),
    ])
    assert sdk_precedence.reasoning_content == "formal: "
