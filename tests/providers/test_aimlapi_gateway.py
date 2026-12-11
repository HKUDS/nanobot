import json

import httpx
import pytest
from openai import AsyncOpenAI

from nanobot.config.schema import Config
from nanobot.providers.factory import make_provider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.routing import resolve_provider_route
from nanobot.webui.settings_models import provider_models_payload, resolve_settings_provider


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


def test_catalog_filters_non_chat_models_before_deduplication(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "nanobot.webui.settings_models.resolve_url_target",
        lambda *_args, **_kwargs: (True, "", ("93.184.216.34",)),
    )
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


def test_custom_endpoint_accepts_standard_openai_model_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "nanobot.webui.settings_models.resolve_url_target",
        lambda *_args, **_kwargs: (True, "", ("93.184.216.34",)),
    )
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
