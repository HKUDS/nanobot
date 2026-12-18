import asyncio
import hashlib
import json

import httpx

from nanobot.config.schema import Config, ProvidersConfig
from nanobot.providers.base import ProviderCallContext
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import PROVIDERS, ModelAPICapabilities, find_by_name


def _fake_responses_output() -> dict[str, object]:
    return {
        "output": [{
            "type": "message",
            "content": [{"type": "output_text", "text": "ok"}],
        }],
        "status": "completed",
        "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    }


def _affinity_provider(name: str) -> OpenAICompatProvider:
    return OpenAICompatProvider(api_key=None, default_model="opencode/o3", spec=find_by_name(name))


def test_opencode_config_registry_and_request_normalization() -> None:
    config = ProvidersConfig()
    assert hasattr(config, "opencode")
    assert hasattr(config, "opencode_zen")
    assert hasattr(config, "opencode_go")

    specs = {spec.name: spec for spec in PROVIDERS}
    zen = specs["opencode"]
    assert zen.backend == "openai_compat"
    assert zen.env_key == "OPENCODE_API_KEY"
    assert zen.display_name == "OpenCode Zen"
    assert zen.is_gateway is True
    assert zen.detect_by_base_keyword == "opencode.ai/inference/openai"
    assert zen.default_api_base == "https://opencode.ai/inference/openai/v1"
    assert "opencode" in zen.strip_model_prefixes

    zen_compat = specs["opencode_zen"]
    assert zen_compat.env_key == "OPENCODE_API_KEY"
    assert zen_compat.default_api_base == zen.default_api_base

    go = specs["opencode_go"]
    assert go.backend == "openai_compat"
    assert go.env_key == "OPENCODE_API_KEY"
    assert go.display_name == "OpenCode Go"
    assert go.is_gateway is True
    assert go.detect_by_base_keyword == "opencode.ai/inference/go/openai"
    assert go.default_api_base == "https://opencode.ai/inference/go/openai/v1"
    assert "opencode-go" in go.strip_model_prefixes

    for alias, expected_name in (
        ("opencode", "opencode"),
        ("opencode_zen", "opencode_zen"),
        ("opencode-go", "opencode_go"),
    ):
        found = find_by_name(alias)
        assert found is not None and found.name == expected_name, alias

    forced_cases = [
        ("opencode", "opencode", "opencode/o3", "https://opencode.ai/inference/openai/v1"),
        ("opencodeZen", "opencode_zen", "opencode/o3", "https://opencode.ai/inference/openai/v1"),
        ("opencodeGo", "opencode_go", "opencode-go/o3", "https://opencode.ai/inference/go/openai/v1"),
    ]
    for cfg_key, provider_name, model, expected_base in forced_cases:
        forced = Config.model_validate(
            {
                "providers": {cfg_key: {"apiKey": "opencode-key"}},
                "agents": {"defaults": {"provider": provider_name, "model": model}},
            }
        )
        assert forced.get_provider_name() == provider_name
        assert forced.get_api_key() == "opencode-key"
        assert forced.get_api_base() == expected_base

    for spec_name, prefixed_model in (("opencode", "opencode/o3"), ("opencode_go", "opencode-go/o3")):
        provider = OpenAICompatProvider(
            api_key=None,
            default_model=prefixed_model,
            spec=find_by_name(spec_name),
        )
        kwargs = provider._build_kwargs(
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            model=prefixed_model,
            max_tokens=1024,
            temperature=0.7,
            reasoning_effort=None,
            tool_choice=None,
        )
        assert kwargs["model"] == "o3", spec_name

    for model in ("muse-spark-1.2-contributor", "muse-spark-1.3-contributor"):
        provider = OpenAICompatProvider(
            api_key=None,
            default_model=f"opencode-go/{model}",
            spec=find_by_name("opencode_go"),
        )
        assert provider._should_use_responses_api(model, None) is True, model
        assert provider._should_use_responses_api(f"opencode-go/{model}", None) is True, model
        assert provider._should_use_responses_api("opencode-go/kimi-k2.5", None) is False, model


def test_opencode_affinity_headers_and_hostname_matching() -> None:
    ctx = ProviderCallContext(session_id="s-1")
    expected = {"x-opencode-session": hashlib.sha256(b"s-1").hexdigest()}
    for name in ("opencode", "opencode_go", "opencode_zen"):
        assert _affinity_provider(name)._opencode_affinity_headers(ctx) == expected
    relayed = OpenAICompatProvider(api_key=None, default_model="o3", api_base="https://opencode.ai/zen/v1")
    assert relayed._opencode_affinity_headers(ctx) == expected

    assert _affinity_provider("opencode")._opencode_affinity_headers(ProviderCallContext()) is None
    plain = OpenAICompatProvider(api_key=None, default_model="gpt-4o", spec=find_by_name("openai"))
    assert plain._opencode_affinity_headers(ctx) is None
    openai_base = OpenAICompatProvider(api_key=None, default_model="gpt-4o", api_base="https://api.openai.com/v1")
    assert openai_base._opencode_affinity_headers(ctx) is None

    hostname_cases = [
        ("https://OPENCODE.AI/zen/v1", True),
        ("https://relay.opencode.ai/v1", True),
        ("https://opencode.ai./zen/v1", True),
        ("https://opencode.ai.example.com/v1", False),
        ("https://notopencode.ai/v1", False),
        ("https://example.com/opencode.ai", False),
        ("https://example.com/v1?target=opencode.ai", False),
        ("https://opencode.ai@example.com/v1", False),
    ]
    for base, enabled in hostname_cases:
        provider = OpenAICompatProvider(api_base=base)
        assert ("x-opencode-session" in provider._default_headers) is enabled, base


async def test_opencode_wire_affinity(monkeypatch):
    from openai import AsyncOpenAI

    from nanobot.providers import openai_compat_provider

    for raw_api_type in ("chat_completions", "responses", "responses_compaction"):
        for stream in (False, True):
            for configured_header in (None, "x-opencode-session", "X-OpenCode-Session"):
                requests: list[httpx.Request] = []
                rejected: list[httpx.Request] = []
                compaction = raw_api_type == "responses_compaction"
                api_type = "responses" if compaction else raw_api_type

                async def handle(
                    request: httpx.Request,
                    *,
                    _api_type: str = api_type,
                    _stream: bool = stream,
                    _requests: list[httpx.Request] = requests,
                    _rejected: list[httpx.Request] = rejected,
                ) -> httpx.Response:
                    if "context_management" in json.loads(request.content):
                        _rejected.append(request)
                        return httpx.Response(400, json={"error": {
                            "message": "Unsupported parameter: context_management",
                            "type": "invalid_request_error",
                        }})
                    _requests.append(request)
                    await asyncio.sleep(0)
                    if _api_type == "responses":
                        output = _fake_responses_output()
                        output.update(id="resp_test", object="response", created_at=0, model="gpt-5")
                        events = [
                            {"type": "response.output_text.delta", "delta": "ok"},
                            {"type": "response.completed", "response": output},
                        ]
                    else:
                        output = {
                            "id": "chatcmpl-test", "object": "chat.completion", "created": 0,
                            "model": "gpt-5", "choices": [{
                                "index": 0, "message": {"role": "assistant", "content": "ok"},
                                "finish_reason": "stop",
                            }],
                        }
                        events = [{
                            "id": "chatcmpl-test", "object": "chat.completion.chunk", "created": 0,
                            "model": "gpt-5", "choices": [{
                                "index": 0, "delta": {"content": "ok"}, "finish_reason": "stop",
                            }],
                        }]
                    if _stream:
                        payload = "".join(f"data: {json.dumps(event)}\n\n" for event in events)
                        return httpx.Response(200, text=payload, headers={"content-type": "text/event-stream"})
                    return httpx.Response(200, json=output)

                case_label = (raw_api_type, stream, configured_header)
                with monkeypatch.context() as mp:
                    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as transport:
                        def make_client(_transport=transport, **kwargs):
                            return AsyncOpenAI(**{**kwargs, "http_client": _transport})

                        mp.setattr(openai_compat_provider, "AsyncOpenAI", make_client)
                        headers = {"x-custom": "preserved", "x-session-affinity": "existing"}
                        if configured_header:
                            headers[configured_header] = "configured"
                        provider = OpenAICompatProvider(
                            api_key="test",
                            api_base="https://opencode.ai/zen/v1",
                            spec=find_by_name("openai"),
                            model_api=ModelAPICapabilities((api_type,), api_type),
                            extra_headers=headers,
                            default_model="gpt-5",
                            extra_body={"context_management": [{"type": "compaction"}]} if compaction else None,
                        )
                        call = provider.chat_stream_with_retry if stream else provider.chat_with_retry

                        async def send(session_id, _call=call):
                            context = ProviderCallContext(session_id=session_id) if session_id is not None else None
                            result = await _call(
                                messages=[{"role": "user", "content": session_id or "no-context"}],
                                provider_context=context,
                            )
                            assert result.content == "ok", case_label

                        await send(None)
                        fallback = requests[-1].headers["x-opencode-session"]
                        assert fallback.isascii() and fallback, case_label
                        await asyncio.gather(send("sdk:中文"), send("sdk:other"))
                        for request in requests[1:]:
                            body = json.loads(request.content)
                            messages = body["input"] if api_type == "responses" else body["messages"]
                            content = messages[0]["content"]
                            session_id = content if isinstance(content, str) else content[0]["text"]
                            expected = "configured" if configured_header else hashlib.sha256(
                                session_id.encode("utf-8"),
                            ).hexdigest()
                            assert request.headers["x-opencode-session"] == expected, case_label
                        await send("sdk:中文")
                        await send("")
                        await send(None)
                        assert len(requests) == 6, case_label
                        assert requests[3].headers["x-opencode-session"] == (
                            "configured" if configured_header else hashlib.sha256("sdk:中文".encode()).hexdigest()
                        ), case_label
                        assert requests[4].headers["x-opencode-session"] == fallback, case_label
                        assert requests[5].headers["x-opencode-session"] == fallback, case_label
                        if compaction:
                            assert len(rejected) == 6, case_label
                            assert [r.headers["x-opencode-session"] for r in rejected] == [
                                r.headers["x-opencode-session"] for r in requests
                            ], case_label
                        for request in [*requests, *rejected]:
                            assert request.headers["x-custom"] == "preserved", case_label
                            assert request.headers["x-session-affinity"] == "existing", case_label
                            assert len(request.headers.get_list("x-opencode-session")) == 1, case_label
