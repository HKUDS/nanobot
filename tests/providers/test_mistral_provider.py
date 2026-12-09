from __future__ import annotations

from unittest.mock import patch

from openai.types.chat import ChatCompletionChunk
from openai.types.chat.chat_completion_chunk import Choice, ChoiceDelta
from providers.stream_helpers import parse_chunks

from nanobot.config.schema import Config, ProvidersConfig
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import PROVIDERS, find_by_name


def _mistral_provider(default_model: str = "mistral-medium-3-5") -> OpenAICompatProvider:
    spec = find_by_name("mistral")
    assert spec is not None
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        return OpenAICompatProvider(
            api_key="test-key",
            default_model=default_model,
            spec=spec,
        )


def test_mistral_config_registry_and_keyword_routing() -> None:
    assert hasattr(ProvidersConfig(), "mistral")

    specs = {s.name: s for s in PROVIDERS}
    assert "mistral" in specs
    mistral = specs["mistral"]
    assert mistral.env_key == "MISTRAL_API_KEY"
    assert mistral.default_api_base == "https://api.mistral.ai/v1"

    for model in (
        "mistral-large-latest",
        "magistral-medium-latest",
        "ministral-8b-latest",
        "codestral-latest",
        "devstral-medium-latest",
    ):
        config = Config.model_validate({
            "providers": {"mistral": {"apiKey": "test-key"}},
            "agents": {"defaults": {"model": model}},
        })
        assert config.get_provider_name(model) == "mistral", model


def test_mistral_and_magistral_reasoning_effort_mapping() -> None:
    p = _mistral_provider()

    for model, effort in (("mistral-medium-3-5", "low"), ("mistral-vibe-cli-latest", "minimal")):
        kwargs = p._build_kwargs(
            messages=[{"role": "user", "content": "hi"}],
            tools=None, model=model, max_tokens=64, temperature=0.5,
            reasoning_effort=effort, tool_choice=None,
        )
        assert "reasoning_effort" not in kwargs, f"{model}/{effort}"

    for effort in ("medium", "high"):
        kwargs = p._build_kwargs(
            messages=[{"role": "user", "content": "hi"}],
            tools=None, model="mistral-medium-3-5", max_tokens=64, temperature=0.5,
            reasoning_effort=effort, tool_choice=None,
        )
        assert kwargs["reasoning_effort"] == "high", effort

    for effort in ("low", "medium", "high", "minimal"):
        kwargs = p._build_kwargs(
            messages=[{"role": "user", "content": "hi"}],
            tools=None, model="magistral-medium-latest", max_tokens=64, temperature=0.5,
            reasoning_effort=effort, tool_choice=None,
        )
        assert "reasoning_effort" not in kwargs, effort


def test_mistral_thinking_extraction_and_streaming_chunks() -> None:
    p = _mistral_provider()

    # Text + thinking
    parsed_text = p._parse({
        "choices": [{
            "finish_reason": "stop",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": [{"type": "text", "text": "Let me think..."}], "closed": True},
                    {"type": "text", "text": "Final answer is 35."},
                ],
            },
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
    })
    assert parsed_text.content == "Final answer is 35."
    assert parsed_text.reasoning_content == "Let me think..."

    # Tool calls + thinking
    parsed_tc = p._parse({
        "choices": [{
            "finish_reason": "tool_calls",
            "message": {
                "role": "assistant",
                "tool_calls": [{
                    "id": "abc123def",
                    "type": "function",
                    "function": {"name": "get_weather", "arguments": '{"city": "Paris"}'},
                }],
                "content": [{"type": "thinking", "thinking": [{"type": "text", "text": "I should call get_weather."}]}],
            },
        }],
    })
    assert parsed_tc.content in (None, "")
    assert parsed_tc.reasoning_content == "I should call get_weather."
    assert len(parsed_tc.tool_calls) == 1
    assert parsed_tc.tool_calls[0].name == "get_weather"
    assert parsed_tc.tool_calls[0].arguments == {"city": "Paris"}

    # Non-mistral spec ignores thinking blocks
    other_spec = find_by_name("openai")
    assert other_spec is not None
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        other = OpenAICompatProvider(api_key="test-key", default_model="gpt-4o", spec=other_spec)
    parsed_other = other._parse({
        "choices": [{
            "finish_reason": "stop",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": [{"type": "text", "text": "secret"}]},
                    {"type": "text", "text": "hi"},
                ],
            },
        }],
    })
    assert parsed_other.content == "hi"
    assert parsed_other.reasoning_content is None

    # Streaming dict chunks
    stream_dict = parse_chunks([
        {"choices": [{"delta": {"content": [{"type": "thinking", "thinking": [{"type": "text", "text": "step 1 "}]}]}, "finish_reason": None}]},
        {"choices": [{"delta": {"content": [{"type": "thinking", "thinking": [{"type": "text", "text": "step 2"}]}]}, "finish_reason": None}]},
        {"choices": [{"delta": {"content": "final"}, "finish_reason": "stop"}]},
    ])
    assert stream_dict.content == "final"
    assert stream_dict.reasoning_content == "step 1 step 2"

    # Streaming SDK chunks with list-shaped delta.content
    def chunk(content, finish=None) -> ChatCompletionChunk:
        return ChatCompletionChunk(
            id="chatcmpl-mistral",
            object="chat.completion.chunk",
            created=0,
            model="mistral-medium-3-5",
            choices=[Choice(
                index=0,
                delta=ChoiceDelta.model_construct(content=content),
                finish_reason=finish,
            )],
        )

    stream_sdk = parse_chunks([
        chunk([{"type": "thinking", "thinking": [{"type": "text", "text": "ponder"}]}]),
        chunk([{"type": "text", "text": "Hello "}]),
        chunk("world.", finish="stop"),
    ])
    assert stream_sdk.content == "Hello world."
    assert stream_sdk.reasoning_content == "ponder"


def test_mistral_history_sanitization_and_tool_call_id_normalization() -> None:
    p = _mistral_provider()

    # Strips reasoning_content
    stripped = p._sanitize_messages([
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "Hello!", "reasoning_content": "internal thoughts"},
        {"role": "user", "content": "follow up"},
    ])
    assert all("reasoning_content" not in msg for msg in stripped)
    assert stripped[1]["content"] == "Hello!"

    # Normalizes long tool_call_ids to 9-char alphanumeric matching tool result
    norm = p._sanitize_messages([
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "tool_calls": [{
                "id": "call_abc_xyz_too_long_for_mistral",
                "type": "function",
                "function": {"name": "x", "arguments": "{}"},
            }],
        },
        {"role": "tool", "tool_call_id": "call_abc_xyz_too_long_for_mistral", "content": "ok"},
    ])
    assistant_id = norm[1]["tool_calls"][0]["id"]
    tool_id = norm[2]["tool_call_id"]
    assert len(assistant_id) == 9 and assistant_id.isalnum() and assistant_id == tool_id

    # Preserves assistant text alongside tool_calls
    with_text = p._sanitize_messages([
        {"role": "user", "content": "check"},
        {
            "role": "assistant",
            "content": "I will inspect it.",
            "tool_calls": [{
                "id": "call_1",
                "type": "function",
                "function": {"name": "read_file", "arguments": "{}"},
            }],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "done"},
    ])
    assert with_text[1]["content"] == "I will inspect it."
