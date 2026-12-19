"""Tests for Gemini thought_signature round-trip through extra_content.

The Gemini OpenAI-compatibility API returns tool calls with an extra_content
field: ``{"google": {"thought_signature": "..."}}``.  This MUST survive the
parse → serialize round-trip so the model can continue reasoning.
"""

from unittest.mock import patch

from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks

from nanobot.providers.base import ToolCallRequest
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import ProviderSpec

GEMINI_EXTRA = {"google": {"thought_signature": "sig-abc-123"}}


def _make_sdk_response_with_extra_content() -> ChatCompletion:
    return ChatCompletion.model_validate({
        "id": "chatcmpl-gemini",
        "object": "chat.completion",
        "created": 0,
        "model": "gemini-3.1-pro-preview",
        "choices": [{
            "index": 0,
            "finish_reason": "tool_calls",
            "message": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": {
                        "name": "get_weather", "arguments": '{"city":"Tokyo"}', "inner": "value",
                    },
                    "extra_content": GEMINI_EXTRA,
                    "provider_tag": "opaque",
                }],
            },
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    })


def _gemini_provider() -> OpenAICompatProvider:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        return OpenAICompatProvider(
            spec=ProviderSpec(
                name="gemini", keywords=("gemini",), env_key="GEMINI_API_KEY",
                request_apis=("chat_completions", "responses"),
            )
        )


def _tool_call(tc_id: str, name: str, *, signed: bool = False) -> dict:
    tc: dict = {
        "id": tc_id,
        "type": "function",
        "function": {"name": name, "arguments": "{}"},
    }
    if signed:
        tc["extra_content"] = GEMINI_EXTRA
    return tc


def test_tool_call_request_serialization_of_extra_and_provider_fields() -> None:
    tc_extra = ToolCallRequest(
        id="abc123xyz", name="read_file", arguments={"path": "todo.md"}, extra_content=GEMINI_EXTRA,
    )
    payload_extra = tc_extra.to_openai_tool_call()
    assert payload_extra["extra_content"] == GEMINI_EXTRA
    assert payload_extra["function"]["arguments"] == '{"path": "todo.md"}'

    tc_provider = ToolCallRequest(
        id="abc123xyz",
        name="read_file",
        arguments={"path": "todo.md"},
        provider_specific_fields={"custom_key": "custom_val"},
        function_provider_specific_fields={"inner": "value"},
    )
    payload_provider = tc_provider.to_openai_tool_call()
    assert payload_provider["provider_specific_fields"] == {"custom_key": "custom_val"}
    assert payload_provider["function"]["provider_specific_fields"] == {"inner": "value"}

    payload_plain = ToolCallRequest(id="x", name="fn", arguments={}).to_openai_tool_call()
    assert "extra_content" not in payload_plain
    assert "provider_specific_fields" not in payload_plain
    assert "provider_specific_fields" not in payload_plain["function"]


def test_parse_and_chunks_preserve_extra_content_and_deduplicate_ids() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    # SDK object
    sdk_res = provider._parse(_make_sdk_response_with_extra_content())
    assert len(sdk_res.tool_calls) == 1
    tc = sdk_res.tool_calls[0]
    assert tc.name == "get_weather"
    assert tc.extra_content == GEMINI_EXTRA
    assert tc.provider_specific_fields == {"provider_tag": "opaque"}
    assert tc.function_provider_specific_fields == {"inner": "value"}
    sdk_payload = tc.to_openai_tool_call()
    assert sdk_payload["extra_content"] == GEMINI_EXTRA
    assert sdk_payload["provider_specific_fields"] == {"provider_tag": "opaque"}
    assert sdk_payload["function"]["provider_specific_fields"] == {"inner": "value"}

    # Dict response
    dict_res = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "get_weather", "arguments": '{"city":"Tokyo"}'},
                    "extra_content": GEMINI_EXTRA,
                }],
            },
            "finish_reason": "tool_calls",
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    })
    assert len(dict_res.tool_calls) == 1
    assert dict_res.tool_calls[0].name == "get_weather"
    assert dict_res.tool_calls[0].extra_content == GEMINI_EXTRA
    assert dict_res.tool_calls[0].to_openai_tool_call()["extra_content"] == GEMINI_EXTRA

    # Deduplicates duplicate tool call IDs across dict and SDK paths
    dup_dict = {
        "id": "chatcmpl-parallel",
        "object": "chat.completion",
        "created": 0,
        "model": "test-model",
        "choices": [
            {
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [{
                        "id": "call_same",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path":"a.txt"}'},
                    }],
                },
                "finish_reason": "tool_calls",
            },
            {
                "index": 1,
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [{
                        "id": "call_same",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'},
                    }],
                },
                "finish_reason": "tool_calls",
            },
        ],
    }
    for as_sdk in (False, True):
        dedup_res = provider._parse(ChatCompletion.model_validate(dup_dict) if as_sdk else dup_dict)
        ids = [c.id for c in dedup_res.tool_calls]
        assert len(ids) == 2 and ids[0] == "call_same" and ids[1] != "call_same" and len(set(ids)) == 2
        assert [c.arguments for c in dedup_res.tool_calls] == [{"path": "a.txt"}, {"path": "b.txt"}]

    # Streaming chunks: SDK and dict
    sdk_chunk = ChatCompletionChunk.model_validate({
        "id": "chatcmpl-gemini",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "gemini-3.1-pro-preview",
        "choices": [{
            "index": 0,
            "finish_reason": "tool_calls",
            "delta": {"tool_calls": [{
                "index": 0,
                "id": "call_1",
                "type": "function",
                "function": {"name": "get_weather", "arguments": '{"city":"Tokyo"}', "inner": "value"},
                "extra_content": GEMINI_EXTRA,
                "provider_tag": "opaque",
            }]},
        }],
    })
    sdk_chunk_res = parse_chunks([sdk_chunk])
    stc = sdk_chunk_res.tool_calls[0]
    assert stc.extra_content == GEMINI_EXTRA
    assert stc.provider_specific_fields == {"provider_tag": "opaque"}
    assert stc.function_provider_specific_fields == {"inner": "value"}
    spayload = stc.to_openai_tool_call()
    assert spayload["extra_content"] == GEMINI_EXTRA
    assert spayload["provider_specific_fields"] == {"provider_tag": "opaque"}
    assert spayload["function"]["provider_specific_fields"] == {"inner": "value"}

    dict_chunk_res = parse_chunks([{
        "choices": [{
            "finish_reason": "tool_calls",
            "delta": {
                "content": None,
                "tool_calls": [{
                    "index": 0,
                    "id": "call_1",
                    "function": {"name": "get_weather", "arguments": '{"city":"Tokyo"}'},
                    "extra_content": GEMINI_EXTRA,
                }],
            },
        }],
    }])
    assert len(dict_chunk_res.tool_calls) == 1
    assert dict_chunk_res.tool_calls[0].extra_content == GEMINI_EXTRA
    assert dict_chunk_res.tool_calls[0].to_openai_tool_call()["extra_content"] == GEMINI_EXTRA


def test_gemini_sanitize_backfills_and_preserves_signed_or_parallel_calls() -> None:
    # Non-Gemini preserves stale extra_content and keeps unsigned tool calls
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        non_gemini = OpenAICompatProvider()

    stale_sanitized = non_gemini._sanitize_messages([
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": None, "tool_calls": [_tool_call("call_1", "fn", signed=True)]},
        {"role": "tool", "content": "ok", "tool_call_id": "call_1"},
        {"role": "user", "content": "thanks"},
    ])
    assert stale_sanitized[1]["tool_calls"][0]["extra_content"] == GEMINI_EXTRA

    unsigned_non_gemini = non_gemini._sanitize_messages([
        {"role": "system", "content": "Working-memory checkpoint"},
        {"role": "assistant", "content": None, "tool_calls": [_tool_call("default_api:exec", "exec")]},
        {"role": "tool", "content": "done", "tool_call_id": "default_api:exec"},
        {"role": "user", "content": "thanks"},
    ])
    assert len(unsigned_non_gemini[1]["tool_calls"]) == 1
    assert unsigned_non_gemini[2]["role"] == "tool"
    assert unsigned_non_gemini[2]["tool_call_id"] == unsigned_non_gemini[1]["tool_calls"][0]["id"]

    gemini = _gemini_provider()

    # Backfills single unsigned call and keeps results
    single = gemini._sanitize_messages([
        {"role": "user", "content": "check the sensor"},
        {"role": "assistant", "content": "On it.", "tool_calls": [_tool_call("default_api:exec", "exec")]},
        {"role": "tool", "content": "done", "tool_call_id": "default_api:exec"},
        {"role": "user", "content": "thanks"},
    ])
    assert [m["role"] for m in single] == ["user", "assistant", "tool", "user"]
    assert single[1]["tool_calls"][0]["extra_content"]["google"]["thought_signature"] == "skip_thought_signature_validator"
    assert single[2]["tool_call_id"] == single[1]["tool_calls"][0]["id"]
    assert single[2]["content"] == "done"

    # Preserves parallel calls when only first is signed
    p_first_signed = gemini._sanitize_messages([
        {"role": "user", "content": "do both"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [_tool_call("call_signed", "read_file", signed=True), _tool_call("default_api:exec", "exec")],
        },
        {"role": "tool", "content": "file contents", "tool_call_id": "call_signed"},
        {"role": "tool", "content": "done", "tool_call_id": "default_api:exec"},
        {"role": "user", "content": "thanks"},
    ])
    assert [m["role"] for m in p_first_signed] == ["user", "assistant", "tool", "tool", "user"]
    calls = p_first_signed[1]["tool_calls"]
    assert len(calls) == 2 and calls[0]["extra_content"] == GEMINI_EXTRA and "extra_content" not in calls[1]
    assert p_first_signed[2]["tool_call_id"] == calls[0]["id"] and p_first_signed[2]["content"] == "file contents"
    assert p_first_signed[3]["tool_call_id"] == calls[1]["id"] and p_first_signed[3]["content"] == "done"

    # Backfills only first cross-provider unsigned parallel call
    p_both_unsigned = gemini._sanitize_messages([
        {"role": "user", "content": "do both"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [_tool_call("call_1", "read_file"), _tool_call("call_2", "exec")],
        },
        {"role": "tool", "content": "file contents", "tool_call_id": "call_1"},
        {"role": "tool", "content": "done", "tool_call_id": "call_2"},
    ])
    u_calls = p_both_unsigned[1]["tool_calls"]
    assert len(u_calls) == 2
    assert u_calls[0]["extra_content"]["google"]["thought_signature"] == "skip_thought_signature_validator"
    assert "extra_content" not in u_calls[1]
    assert [m["content"] for m in p_both_unsigned[2:]] == ["file contents", "done"]

    # Requires signature on first parallel call even if second is signed
    p_second_signed = gemini._sanitize_messages([
        {"role": "user", "content": "do both"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [_tool_call("call_1", "read_file"), _tool_call("call_2", "exec", signed=True)],
        },
        {"role": "tool", "content": "contents", "tool_call_id": "call_1"},
        {"role": "tool", "content": "done", "tool_call_id": "call_2"},
    ])
    s_calls = p_second_signed[1]["tool_calls"]
    assert s_calls[0]["extra_content"]["google"]["thought_signature"] == "skip_thought_signature_validator"
    assert s_calls[1]["extra_content"] == GEMINI_EXTRA

    # Replay preserves signed tool calls after system message
    replay = gemini._sanitize_messages([
        {"role": "system", "content": "Working-memory checkpoint"},
        {"role": "assistant", "content": None, "tool_calls": [_tool_call("call_1", "get_weather", signed=True)]},
        {"role": "tool", "content": "sunny", "tool_call_id": "call_1"},
        {"role": "user", "content": "thanks"},
    ])
    assert [m["role"] for m in replay] == ["system", "user", "assistant", "tool", "user"]
    assert len(replay[2]["tool_calls"]) == 1
    assert replay[2]["tool_calls"][0]["extra_content"] == GEMINI_EXTRA
    assert replay[3]["tool_call_id"] == replay[2]["tool_calls"][0]["id"]


def test_gemini_sanitize_malformed_duplicate_ids_and_immutability() -> None:
    gemini = _gemini_provider()

    # Malformed None entry dropped without crashing
    malformed = gemini._sanitize_messages([
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": None, "tool_calls": [None]},
        {"role": "user", "content": "continue"},
    ])
    assert not any(m.get("tool_calls") for m in malformed)

    # Duplicate tool IDs matched by call instance
    dups = gemini._sanitize_messages([
        {"role": "user", "content": "old request"},
        {"role": "assistant", "content": None, "tool_calls": [_tool_call("reused", "old_tool")]},
        {"role": "tool", "content": "old result", "tool_call_id": "reused"},
        {"role": "user", "content": "new request"},
        {"role": "assistant", "content": None, "tool_calls": [_tool_call("reused", "new_tool", signed=True)]},
        {"role": "tool", "content": "new result", "tool_call_id": "reused"},
    ])
    assert any(m.get("content") == "old result" for m in dups)
    assert any(m.get("content") == "new result" for m in dups)
    dup_calls = [c for m in dups for c in m.get("tool_calls", [])]
    assert len(dup_calls) == 2
    assert dup_calls[0]["function"]["name"] == "old_tool"
    assert dup_calls[0]["extra_content"]["google"]["thought_signature"] == "skip_thought_signature_validator"
    assert dup_calls[1]["function"]["name"] == "new_tool"

    # Backfill does not mutate caller history
    orig_call = _tool_call("call_1", "read_file")
    immut = gemini._sanitize_messages([
        {"role": "user", "content": "read it"},
        {"role": "assistant", "content": None, "tool_calls": [orig_call]},
        {"role": "tool", "content": "contents", "tool_call_id": "call_1"},
    ])
    assert "extra_content" not in orig_call
    assert immut[1]["tool_calls"][0]["extra_content"]["google"]["thought_signature"] == "skip_thought_signature_validator"
