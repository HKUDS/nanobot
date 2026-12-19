from __future__ import annotations

from typing import Any

import pytest

from nanobot.config.schema import Config, ProvidersConfig
from nanobot.providers.bedrock_provider import BedrockProvider
from nanobot.providers.registry import find_by_name

CACHE_POINT = {"cachePoint": {"type": "default"}}


class FakeClient:
    def __init__(
        self,
        *,
        response: dict[str, Any] | None = None,
        stream_events: list[dict[str, Any]] | None = None,
        error: Exception | None = None,
    ) -> None:
        self.response = response
        self.stream_events = stream_events or []
        self.error = error
        self.calls: list[dict[str, Any]] = []
        self.stream_calls: list[dict[str, Any]] = []

    def converse(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return self.response or {}

    def converse_stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        if self.error:
            raise self.error
        return {"stream": iter(self.stream_events)}


class FakeBedrockError(Exception):
    def __init__(self) -> None:
        super().__init__("too many requests")
        self.response = {
            "ResponseMetadata": {
                "HTTPStatusCode": 429,
                "HTTPHeaders": {"retry-after": "3"},
            },
            "Error": {
                "Code": "ThrottlingException",
                "Message": "Rate exceeded",
            },
        }


def _sampling_and_thinking(model: str, reasoning_effort: str | None) -> tuple[dict[str, Any], dict[str, Any] | None]:
    provider = BedrockProvider(region="us-east-1", client=FakeClient())
    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model=model,
        max_tokens=2048,
        temperature=0.1,
        reasoning_effort=reasoning_effort,
        tool_choice=None,
    )
    return kwargs["inferenceConfig"], kwargs.get("additionalModelRequestFields")


def _tool(name: str) -> dict[str, Any]:
    return {"type": "function", "function": {"name": name, "parameters": {"type": "object"}}}


def _cache_kwargs(model: str, messages: list[dict[str, Any]]) -> dict[str, Any]:
    provider = BedrockProvider(region="us-east-1", client=FakeClient())
    return provider._build_kwargs(
        messages=messages,
        tools=[_tool("read_file"), _tool("write_file"), _tool("mcp_docs_search")],
        model=model,
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )


CONVERSATION = [
    {"role": "system", "content": "You are helpful."},
    {"role": "user", "content": "hi"},
    {"role": "assistant", "content": "hello"},
    {"role": "user", "content": "read x"},
]


async def _append_delta(deltas: list[str], text: str) -> None:
    deltas.append(text)


def test_bedrock_registration_sampling_thinking_and_overrides() -> None:
    # Registry registration and config matching without API key.
    spec = find_by_name("bedrock")
    assert spec is not None
    assert spec.backend == "bedrock"
    assert spec.is_direct is True
    assert hasattr(ProvidersConfig(), "bedrock")

    cfg = Config.model_validate({
        "agents": {"defaults": {"model": "bedrock/global.anthropic.claude-opus-4-7"}},
        "providers": {"bedrock": {"region": "us-east-1"}},
    })
    assert cfg.get_provider_name() == "bedrock"
    assert cfg.get_provider().region == "us-east-1"

    # Adaptive-only Claude models omit temperature.
    for model in (
        "bedrock/global.anthropic.claude-opus-4-7",
        "bedrock/us.anthropic.claude-opus-4-8",
        "bedrock/us.anthropic.claude-sonnet-5",
        "bedrock/us.anthropic.claude-opus-5",
        "bedrock/us.anthropic.claude-haiku-5-5",
        "bedrock/global.anthropic.claude-sonnet-5-5",
        "bedrock/arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-opus-5-5",
    ):
        inference_config, _ = _sampling_and_thinking(model, None)
        assert inference_config == {"maxTokens": 2048}, f"unexpected inferenceConfig for {model}"

    # Older Claude models keep temperature and skip thinking fields.
    for model in (
        "bedrock/us.anthropic.claude-sonnet-4-6",
        "bedrock/us.anthropic.claude-opus-4-6-v1",
        "bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0",
        "bedrock/anthropic.claude-3-haiku-20240307-v1:0",
    ):
        inference_config, additional = _sampling_and_thinking(model, "low")
        assert inference_config == {"maxTokens": 2048, "temperature": 0.1}, f"failed for {model}"
        assert additional is None, f"unexpected additionalModelRequestFields for {model}"

    # Reasoning effort maps to model-specific Bedrock thinking fields.
    for model, reasoning_effort, expected in (
        ("claude-opus-4-7", None, None),
        ("claude-opus-4-7", "adaptive", {"thinking": {"type": "adaptive"}}),
        ("claude-opus-4-7", "medium", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "medium"}}),
        ("claude-sonnet-5-5", "XHIGH", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "xhigh"}}),
        ("claude-opus-4-7", "none", None),
        ("claude-opus-4-8", "none", None),
        ("claude-sonnet-5", "none", {"thinking": {"type": "disabled"}}),
        ("claude-opus-5", "none", {"thinking": {"type": "disabled"}}),
        ("claude-haiku-5-5", "none", {"thinking": {"type": "disabled"}}),
        ("claude-sonnet-5-5", "none", {"thinking": {"type": "between_tools"}}),
        ("claude-opus-5-5", "none", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "low"}}),
        ("claude-fable-5-2", "none", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "low"}}),
    ):
        _, additional = _sampling_and_thinking(f"bedrock/us.anthropic.{model}", reasoning_effort)
        assert additional == expected, f"failed for {model} effort={reasoning_effort!r}"

    # extra_body overrides mapped effort.
    override_provider = BedrockProvider(
        region="us-east-1", client=FakeClient(), extra_body={"output_config": {"effort": "high"}},
    )
    override_kwargs = override_provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="bedrock/us.anthropic.claude-sonnet-5-5",
        max_tokens=2048,
        temperature=0.1,
        reasoning_effort="low",
        tool_choice=None,
    )
    assert override_kwargs["additionalModelRequestFields"] == {
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": "high"},
    }

    # Generic non-Claude Bedrock models keep temperature and omit Anthropic thinking/toolConfig.
    generic_provider = BedrockProvider(region="us-east-1", client=FakeClient())
    generic_kwargs = generic_provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="bedrock/amazon.nova-lite-v1:0",
        max_tokens=1024,
        temperature=0.3,
        reasoning_effort="medium",
        tool_choice=None,
    )
    assert generic_kwargs["modelId"] == "amazon.nova-lite-v1:0"
    assert generic_kwargs["inferenceConfig"] == {"maxTokens": 1024, "temperature": 0.3}
    assert "additionalModelRequestFields" not in generic_kwargs
    assert "toolConfig" not in generic_kwargs


def test_bedrock_message_tool_conversion_repair_and_history_compat() -> None:
    provider = BedrockProvider(region="us-east-1", client=FakeClient())
    tools = [{
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a file",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
        },
    }]
    messages = [
        {"role": "system", "content": "You are helpful."},
        {"role": "user", "content": "read x"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": "toolu_1",
                "type": "function",
                "function": {"name": "read_file", "arguments": '{"path": "x"}'},
            }],
        },
        {"role": "tool", "tool_call_id": "toolu_1", "name": "read_file", "content": "ok"},
        {"role": "user", "content": "continue"},
    ]

    kwargs = provider._build_kwargs(
        messages=messages,
        tools=tools,
        model="bedrock/anthropic.claude-opus-4-7",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice="required",
    )
    assert kwargs["system"] == [{"text": "You are helpful."}, CACHE_POINT]
    assert kwargs["messages"][1]["content"] == [
        {
            "toolUse": {
                "toolUseId": "toolu_1",
                "name": "read_file",
                "input": {"path": "x"},
            }
        },
        CACHE_POINT,
    ]
    assert kwargs["messages"][2]["role"] == "user"
    assert kwargs["messages"][2]["content"][0]["toolResult"]["toolUseId"] == "toolu_1"
    assert kwargs["messages"][2]["content"][1] == {"text": "continue"}
    assert kwargs["toolConfig"]["tools"][0]["toolSpec"]["name"] == "read_file"
    assert kwargs["toolConfig"]["toolChoice"] == {"any": {}}

    # Malformed historical tool arguments are repaired.
    repaired = BedrockProvider._tool_use_block({
        "id": "toolu_1",
        "function": {"name": "read_file", "arguments": '{path:"foo.txt"}'},
    })
    assert repaired is not None
    assert repaired["toolUse"]["input"] == {"path": "foo.txt"}

    # Historical tool blocks retain a noop toolConfig when active tools list is empty.
    hist_kwargs = provider._build_kwargs(
        messages=messages[1:],
        tools=[],
        model="bedrock/anthropic.claude-opus-4-7",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert any("toolUse" in block for msg in hist_kwargs["messages"] for block in msg["content"])
    assert any("toolResult" in block for msg in hist_kwargs["messages"] for block in msg["content"])
    assert hist_kwargs["toolConfig"]["tools"][0]["toolSpec"]["name"] == "nanobot_noop"
    assert "toolChoice" not in hist_kwargs["toolConfig"]


def test_bedrock_merges_blocks_before_handling_assistant_boundaries() -> None:
    provider = BedrockProvider(region="us-east-1", client=FakeClient())
    assistants = [{"role": "assistant", "content": text} for text in ("a", "b")]
    blocks = [{"text": "a"}, {"text": "b"}]
    _, alone = provider._convert_messages(assistants)
    assert alone == [{"role": "user", "content": blocks}]

    _, turns = provider._convert_messages([*assistants, {"role": "user", "content": "c"}, *assistants])
    assert turns == [
        {"role": "user", "content": [{"text": "(conversation continued)"}]},
        {"role": "assistant", "content": blocks},
        {"role": "user", "content": [{"text": "c"}]},
    ]


def test_bedrock_prompt_cache_point_placement_and_allowlist() -> None:
    # Claude gets cache points on system, tool boundary, MCP boundary, and penultimate turn.
    kwargs = _cache_kwargs("bedrock/us.anthropic.claude-sonnet-4-6", CONVERSATION)
    assert kwargs["system"] == [{"text": "You are helpful."}, CACHE_POINT]
    tools = kwargs["toolConfig"]["tools"]
    assert [t.get("toolSpec", {}).get("name", "cachePoint") for t in tools] == [
        "read_file", "write_file", "cachePoint", "mcp_docs_search", "cachePoint",
    ]
    assert kwargs["messages"][1]["content"] == [{"text": "hello"}, CACHE_POINT]
    assert kwargs["messages"][2]["content"] == [{"text": "read x"}]

    # First Claude turn marks system and tools only.
    first_turn = _cache_kwargs("bedrock/global.anthropic.claude-opus-4-7", CONVERSATION[:2])
    assert first_turn["system"][-1] == CACHE_POINT
    assert first_turn["toolConfig"]["tools"][-1] == CACHE_POINT
    assert first_turn["messages"] == [{"role": "user", "content": [{"text": "hi"}]}]

    # Models outside the Claude cache allowlist receive no cache points.
    for model in (
        "bedrock/amazon.nova-lite-v1:0",
        "bedrock/us.anthropic.claude-3-haiku-20240307-v1:0",
    ):
        no_cache = _cache_kwargs(model, CONVERSATION)
        blocks = [*no_cache["system"], *no_cache["toolConfig"]["tools"]]
        blocks += [block for msg in no_cache["messages"] for block in msg["content"]]
        assert not any("cachePoint" in block for block in blocks), f"unexpected cachePoint for {model}"


def test_bedrock_response_and_usage_parsing() -> None:
    response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {"reasoningContent": {"reasoningText": {"text": "think", "signature": "sig"}}},
                    {"text": "hello"},
                    {"toolUse": {"toolUseId": "t1", "name": "search", "input": {"q": "x"}}},
                ],
            }
        },
        "stopReason": "tool_use",
        "usage": {
            "inputTokens": 10,
            "outputTokens": 5,
            "totalTokens": 15,
            "cacheReadInputTokens": 2,
        },
    }
    result = BedrockProvider._parse_response(response)
    assert result.content == "hello"
    assert result.finish_reason == "tool_calls"
    assert result.usage is not None
    assert result.usage.input_tokens == 12
    assert result.usage.output_tokens == 5
    assert result.usage.cache_read_tokens == 2
    assert result.usage.cache_write_tokens is None
    assert result.reasoning_content == "think"
    assert result.thinking_blocks == [{"type": "thinking", "thinking": "think", "signature": "sig"}]
    assert result.tool_calls[0].id == "t1"
    assert result.tool_calls[0].arguments == {"q": "x"}

    # Cache reporting and logical input token accounting across wire shapes.
    for wire_usage, expected_read, expected_write, expected_input in (
        ({"inputTokens": 5, "outputTokens": 1}, None, None, 5),
        (
            {"inputTokens": 5, "outputTokens": 1, "cacheReadInputTokens": 0, "cacheWriteInputTokens": 0},
            0,
            0,
            5,
        ),
        (
            {"inputTokens": 5, "outputTokens": 1, "cacheReadInputTokens": 7, "cacheWriteInputTokens": 3},
            7,
            3,
            15,
        ),
    ):
        usage = BedrockProvider._usage(wire_usage)
        assert usage is not None
        assert usage.cache_read_tokens == expected_read
        assert usage.cache_write_tokens == expected_write
        assert usage.input_tokens == expected_input


@pytest.mark.asyncio
async def test_bedrock_chat_stream_aggregation_retries_and_error_metadata() -> None:
    # Stream EOF without stopReason triggers retry and returns connection error.
    eof_client = FakeClient(stream_events=[
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "partial summary"}}},
    ])
    eof_provider = BedrockProvider(region="us-east-1", client=eof_client)
    eof_provider._CHAT_RETRY_DELAYS = (0,)
    eof_result = await eof_provider.chat_stream_with_retry([{"role": "user", "content": "summarize"}])
    assert eof_result.finish_reason == "error"
    assert eof_result.error_kind == "connection"
    assert len(eof_client.stream_calls) == 2

    # Stream aggregates text deltas, chunked tool_use JSON, stopReason, and usage.
    stream_client = FakeClient(stream_events=[
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "he"}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "llo"}}},
        {
            "contentBlockStart": {
                "contentBlockIndex": 1,
                "start": {"toolUse": {"toolUseId": "t1", "name": "search"}},
            }
        },
        {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"toolUse": {"input": '{"q":'}}}},
        {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"toolUse": {"input": '"x"}'}}}},
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {"messageStop": {"stopReason": "tool_use"}},
        {"metadata": {"usage": {"inputTokens": 3, "outputTokens": 4, "totalTokens": 7}}},
    ])
    stream_provider = BedrockProvider(region="us-east-1", client=stream_client)
    deltas: list[str] = []
    stream_result = await stream_provider.chat_stream(
        messages=[{"role": "user", "content": "hi"}],
        model="bedrock/anthropic.claude-opus-4-7",
        on_content_delta=lambda text: _append_delta(deltas, text),
    )
    assert deltas == ["he", "llo"]
    assert stream_result.content == "hello"
    assert stream_result.finish_reason == "tool_calls"
    assert stream_result.usage is not None
    assert stream_result.usage.input_tokens == 3
    assert stream_result.usage.output_tokens == 4
    assert stream_result.usage.total_tokens == 7
    assert stream_result.tool_calls[0].name == "search"
    assert stream_result.tool_calls[0].arguments == {"q": "x"}

    # Throttling exception maps status code, retry flag, code, and retry_after.
    err_provider = BedrockProvider(region="us-east-1", client=FakeClient(error=FakeBedrockError()))
    err_result = await err_provider.chat(messages=[{"role": "user", "content": "hi"}])
    assert err_result.finish_reason == "error"
    assert err_result.error_status_code == 429
    assert err_result.error_should_retry is True
    assert err_result.error_code == "throttlingexception"
    assert err_result.retry_after == 3
