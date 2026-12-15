import json
from io import StringIO
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import httpx
import pytest
from loguru import logger
from openai.types.responses import ResponseFunctionToolCall

from nanobot.providers.base import LLMUsage
from nanobot.providers.openai_responses.converters import (
    convert_messages,
    convert_tools,
    convert_user_message,
    split_tool_call_id,
)
from nanobot.providers.openai_responses.parsing import (
    ResponsesStreamCapture,
    consume_sdk_stream,
    consume_sse,
    consume_sse_with_reasoning,
    is_replayable_finish_reason,
    map_finish_reason,
    parse_response_output,
)
from nanobot.providers.openai_responses.state import (
    build_responses_state,
    is_compaction_compatibility_error,
    prepare_responses_input,
    resolve_compact_threshold,
    responses_state_context_tokens,
    responses_state_items,
)


class TestSplitToolCallId:
    def test_split_tool_call_id_cases(self):
        cases = [
            ("call_abc", ("call_abc", None)),
            ("call_abc|fc_1", ("call_abc", "fc_1")),
            ("call_abc|", ("call_abc", None)),
            (None, ("call_0", None)),
            ("", ("call_0", None)),
            (42, ("call_0", None)),
        ]
        for raw_id, expected in cases:
            assert split_tool_call_id(raw_id) == expected, f"raw_id={raw_id!r}"


class TestConvertUserMessage:
    def test_text_image_mixed_and_meta_stripping(self):
        assert convert_user_message("hello") == {
            "role": "user",
            "content": [{"type": "input_text", "text": "hello"}],
        }
        assert convert_user_message([{"type": "text", "text": "hi"}])["content"] == [
            {"type": "input_text", "text": "hi"},
        ]
        assert convert_user_message([
            {"type": "image_url", "image_url": {"url": "https://img.example/a.png"}},
        ])["content"] == [
            {"type": "input_image", "image_url": "https://img.example/a.png", "detail": "auto"},
        ]
        mixed = convert_user_message([
            {"type": "text", "text": "what's this?"},
            {"type": "image_url", "image_url": {"url": "https://img.example/b.png", "detail": "original"}},
            {"type": "input_audio", "audio_url": "data:audio/wav;base64,AAAA", "_meta": {"path": "local.wav"}},
        ])
        assert mixed["content"] == [
            {"type": "input_text", "text": "what's this?"},
            {"type": "input_image", "image_url": "https://img.example/b.png", "detail": "original"},
            {"type": "input_audio", "audio_url": "data:audio/wav;base64,AAAA"},
        ]

        with_meta = convert_user_message([
            {"type": "text", "text": "hi", "_meta": {"path": "/tmp/x"}},
        ])
        assert "_meta" not in with_meta["content"][0]

    def test_empty_none_and_invalid_blocks_fall_back(self):
        fallback_inputs = [
            [],
            None,
            [{"type": "image_url", "image_url": {}}],
            ["just a string", 42],
        ]
        for raw in fallback_inputs:
            assert convert_user_message(raw)["content"] == [{"type": "input_text", "text": ""}], (
                f"raw={raw!r}"
            )


class TestConvertMessages:
    def test_system_user_assistant_sanitization_and_roundtrip(self):
        instructions, items = convert_messages([
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Hi"},
        ])
        assert instructions == "You are helpful."
        assert len(items) == 1
        assert items[0]["role"] == "user"
        assert items[0]["content"][0]["type"] == "input_text"

        # Multiple system messages: last wins
        instructions, _ = convert_messages([
            {"role": "system", "content": "first"},
            {"role": "system", "content": "second"},
            {"role": "user", "content": "x"},
        ])
        assert instructions == "second"

        # Assistant text message & empty assistant content skipped
        _, assistant_items = convert_messages([{"role": "assistant", "content": "I'll help"}])
        assert assistant_items[0]["type"] == "message"
        assert assistant_items[0]["role"] == "assistant"
        assert assistant_items[0]["content"][0]["type"] == "output_text"
        assert assistant_items[0]["content"][0]["text"] == "I'll help"
        assert "id" not in assistant_items[0]

        _, empty_items = convert_messages([{"role": "assistant", "content": ""}])
        assert len(empty_items) == 0

        # Non-standard keys not leaked
        _, sanitized = convert_messages([{
            "role": "user",
            "content": "hi",
            "extra_field": "should vanish",
            "_meta": {"path": "/tmp"},
        }])
        assert "extra_field" not in str(sanitized[0])
        assert "_meta" not in str(sanitized[0])

        # Full conversation roundtrip
        rt_instructions, rt_items = convert_messages([
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": "Weather in SF?"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "id": "c1|fc1",
                    "function": {"name": "get_weather", "arguments": '{"city":"SF"}'},
                }],
            },
            {"role": "tool", "tool_call_id": "c1", "content": '{"temp":72}'},
        ])
        assert rt_instructions == "Be concise."
        assert len(rt_items) == 3
        assert rt_items[0]["role"] == "user"
        assert rt_items[1]["type"] == "function_call"
        assert rt_items[2]["type"] == "function_call_output"

    def test_preserves_deepseek_reasoning_content_as_array(self):
        _, items = convert_messages([
            {"role": "assistant", "reasoning_content": "think first", "content": "answer"},
        ], preserve_reasoning=True)
        assert items == [
            {
                "type": "reasoning",
                "content": [{"type": "reasoning_text", "text": "think first"}],
            },
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "answer"}],
                "status": "completed",
            },
        ]

        # Regression for PR #5214: DeepSeek's Responses gateway rejects reasoning items
        # whose content is a plain string; content must be a list of parts even with tool_calls.
        _, tool_items = convert_messages([
            {
                "role": "assistant",
                "reasoning_content": "Michael topped up DeepSeek with $10.",
                "content": "",
                "tool_calls": [{
                    "id": "call_1|fc_1",
                    "function": {"name": "list_dir", "arguments": "{}"},
                }],
            },
        ], preserve_reasoning=True)
        assert tool_items[0]["type"] == "reasoning"
        assert tool_items[0]["content"] == [
            {"type": "reasoning_text", "text": "Michael topped up DeepSeek with $10."},
        ]
        assert tool_items[1]["type"] == "function_call"

    def test_assistant_tool_calls_id_stripping_and_argument_repair(self):
        _, items = convert_messages([{
            "role": "assistant",
            "content": None,
            "tool_calls": [{
                "id": "call_abc|fc_1",
                "function": {"name": "get_weather", "arguments": '{"city":"SF"}'},
            }],
        }])
        assert items[0]["type"] == "function_call"
        assert items[0]["call_id"] == "call_abc"
        assert "id" not in items[0]
        assert items[0]["name"] == "get_weather"
        assert items[0]["arguments"] == '{"city": "SF"}'

        # Malformed arguments repaired
        _, repaired = convert_messages([{
            "role": "assistant",
            "content": None,
            "tool_calls": [{
                "id": "call_abc|fc_1",
                "function": {"name": "read_file", "arguments": '{path:"foo.txt"}'},
            }],
        }])
        assert json.loads(repaired[0]["arguments"]) == {"path": "foo.txt"}

        # Discards provider item ids without changing call_ids
        _, paired = convert_messages([
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "id": "call_1|fc_1",
                    "function": {"name": "get_weather", "arguments": "{}"},
                }],
            },
            {"role": "tool", "tool_call_id": "call_1|fc_1", "content": "ok"},
        ])
        assert all("id" not in item for item in paired)
        assert paired[0]["call_id"] == "call_1"
        assert paired[1]["call_id"] == "call_1"

        # Tool call with no id defaults to call_0
        _, no_id = convert_messages([{
            "role": "assistant",
            "content": None,
            "tool_calls": [{"function": {"name": "f1", "arguments": "{}"}}],
        }])
        assert no_id[0]["call_id"] == "call_0"
        assert "id" not in no_id[0]

    def test_tool_message_output_formats(self):
        _, text_items = convert_messages([{
            "role": "tool",
            "tool_call_id": "call_abc",
            "content": "result text",
        }])
        assert text_items[0]["type"] == "function_call_output"
        assert text_items[0]["call_id"] == "call_abc"
        assert text_items[0]["output"] == "result text"

        _, dict_items = convert_messages([{
            "role": "tool",
            "tool_call_id": "call_1",
            "content": {"key": "value"},
        }])
        assert dict_items[0]["output"] == '{"key": "value"}'

        _, img_items = convert_messages([{
            "role": "tool",
            "tool_call_id": "call_1",
            "content": [
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,abc"},
                    "_meta": {"path": "/private/image.png"},
                },
                {"type": "text", "text": "(Image file: image.png)"},
            ],
        }])
        assert img_items[0]["output"] == [
            {
                "type": "input_image",
                "image_url": "data:image/png;base64,abc",
                "detail": "auto",
            },
            {"type": "input_text", "text": "(Image file: image.png)"},
        ]
        assert "_meta" not in str(img_items[0])

        _, file_items = convert_messages([{
            "role": "tool",
            "tool_call_id": "call_1",
            "content": [{
                "type": "input_file",
                "file_id": "file_123",
                "filename": "report.pdf",
                "_meta": {"path": "/private/report.pdf"},
            }],
        }])
        assert file_items[0]["output"] == [{
            "type": "input_file",
            "file_id": "file_123",
            "filename": "report.pdf",
        }]
        assert "_meta" not in str(file_items[0])

        unknown_content = [
            {"type": "text", "text": "status", "code": 7},
            {"kind": "record", "value": 42},
        ]
        _, unknown_items = convert_messages([{
            "role": "tool",
            "tool_call_id": "call_1",
            "content": unknown_content,
        }])
        assert unknown_items[0]["output"] == json.dumps(unknown_content, ensure_ascii=False)


class TestConvertTools:
    def test_standard_unwrapped_defaults_skip_and_multiple(self):
        standard = convert_tools([{
            "type": "function",
            "function": {
                "name": "get_weather",
                "description": "Get weather",
                "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
            },
        }])
        assert len(standard) == 1
        assert standard[0]["type"] == "function"
        assert standard[0]["name"] == "get_weather"
        assert standard[0]["description"] == "Get weather"
        assert "properties" in standard[0]["parameters"]

        assert convert_tools([{"type": "function", "function": {"parameters": {}}}]) == []
        assert convert_tools([{"name": "f1", "description": "d", "parameters": {}}])[0]["name"] == "f1"

        defaults = convert_tools([{"type": "function", "function": {"name": "f"}}])
        assert defaults[0]["description"] == ""
        assert defaults[0]["parameters"] == {}

        multiple = convert_tools([
            {"type": "function", "function": {"name": "a", "parameters": {}}},
            {"type": "function", "function": {"name": "b", "parameters": {}}},
        ])
        assert len(multiple) == 2

    def test_preserves_strict_and_optional_parameters(self):
        for wrapped in (False, True):
            for strict in (None, False, True):
                parameters = {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "customView": {"type": "string", "minLength": 1},
                    },
                    "required": [],
                }
                function = {"name": "list_issues", "parameters": parameters}
                if strict is not None:
                    function["strict"] = strict
                tool = {"type": "function", "function": function} if wrapped else function

                result = convert_tools([tool])[0]

                assert result["strict"] is (strict if strict is not None else False), (
                    f"wrapped={wrapped}, strict={strict}"
                )
                assert result["parameters"] == parameters
                assert parameters["required"] == []
                assert ("strict" in function) is (strict is not None)


class TestMapFinishReason:
    def test_finish_reason_mapping_and_replayability(self):
        mapping_cases = [
            ("completed", "stop"),
            ("incomplete", "length"),
            ("failed", "error"),
            ("cancelled", "error"),
            (None, "stop"),
            ("some_new_status", "stop"),
        ]
        for raw, expected in mapping_cases:
            assert map_finish_reason(raw) == expected, f"raw={raw!r}"

        for finish_reason in ("stop", "tool_calls", "function_call"):
            assert is_replayable_finish_reason(finish_reason) is True, finish_reason

        for finish_reason in ("length", "refusal", "content_filter", "error"):
            assert is_replayable_finish_reason(finish_reason) is False, finish_reason


class TestParseResponseOutput:
    def test_text_refusal_empty_sdk_and_usage(self):
        text_res = parse_response_output({
            "output": [{"type": "message", "role": "assistant",
                        "content": [{"type": "output_text", "text": "Hello!"}]}],
            "status": "completed",
            "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
        })
        assert text_res.content == "Hello!"
        assert text_res.finish_reason == "stop"
        assert text_res.usage == LLMUsage.reported(input_tokens=10, output_tokens=5)
        assert text_res.tool_calls == []

        refusal = "I can’t help with that request."
        refusal_res = parse_response_output(
            {
                "output": [{
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "refusal", "refusal": refusal}],
                }],
                "status": "completed",
                "usage": {},
            },
            state_provider="openai:test",
            state_model="gpt-5.6",
            state_input_items=[{"role": "user", "content": "request"}],
        )
        assert refusal_res.content == refusal
        assert refusal_res.finish_reason == "refusal"
        assert refusal_res.provider_state is None

        empty_res = parse_response_output({"output": [], "status": "completed", "usage": {}})
        assert empty_res.content is None
        assert empty_res.tool_calls == []

        mock = MagicMock()
        mock.model_dump.return_value = {
            "output": [{"type": "message", "role": "assistant",
                        "content": [{"type": "output_text", "text": "sdk"}]}],
            "status": "completed",
            "usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3},
        }
        sdk_res = parse_response_output(mock)
        assert sdk_res.content == "sdk"
        assert sdk_res.usage is not None
        assert sdk_res.usage.input_tokens == 1

        reported_total = parse_response_output({
            "output": [],
            "status": "completed",
            "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 999},
        })
        assert reported_total.usage == LLMUsage.reported(
            input_tokens=10,
            output_tokens=5,
            total_tokens=999,
        )

    def test_tool_calls_malformed_and_falsy_arguments(self):
        tc_res = parse_response_output(
            {
                "output": [{
                    "type": "function_call",
                    "call_id": "call_1",
                    "id": "fc_1",
                    "name": "get_weather",
                    "arguments": '{"city": "SF"}',
                }],
                "status": "completed",
                "usage": {},
            },
            state_provider="openai:test",
            state_model="gpt-5.6",
            state_input_items=[{"role": "user", "content": "weather?"}],
        )
        assert tc_res.content is None
        assert len(tc_res.tool_calls) == 1
        assert tc_res.tool_calls[0].name == "get_weather"
        assert tc_res.tool_calls[0].arguments == {"city": "SF"}
        assert tc_res.tool_calls[0].id == "call_1|fc_1"
        assert tc_res.provider_state is not None

        with patch("nanobot.providers.openai_responses.parsing.logger") as mock_logger:
            bad_res = parse_response_output({
                "output": [{
                    "type": "function_call",
                    "call_id": "c1",
                    "id": "fc1",
                    "name": "f",
                    "arguments": "{bad json",
                }],
                "status": "completed",
                "usage": {},
            })
        assert bad_res.tool_calls[0].arguments == "{bad json"
        mock_logger.warning.assert_called_once()
        assert "Failed to parse tool call arguments" in str(mock_logger.warning.call_args)

        for arguments in ([], False, 0):
            falsy_res = parse_response_output({
                "output": [{
                    "type": "function_call",
                    "call_id": "c1",
                    "id": "fc1",
                    "name": "f",
                    "arguments": arguments,
                }],
                "status": "completed",
                "usage": {},
            })
            assert falsy_res.tool_calls[0].arguments == arguments, f"arguments={arguments!r}"
            assert type(falsy_res.tool_calls[0].arguments) is type(arguments)

    def test_reasoning_summary_and_deepseek_content_extracted(self):
        summary_res = parse_response_output({
            "output": [
                {"type": "reasoning", "summary": [
                    {"type": "summary_text", "text": "I think "},
                    {"type": "summary_text", "text": "therefore I am."},
                ]},
                {"type": "message", "role": "assistant",
                 "content": [{"type": "output_text", "text": "42"}]},
            ],
            "status": "completed",
            "usage": {},
        })
        assert summary_res.content == "42"
        assert summary_res.reasoning_content == "I think therefore I am."

        deepseek_res = parse_response_output({
            "output": [
                {"type": "reasoning", "content": "think first"},
                {"type": "message", "content": [
                    {"type": "output_text", "text": "answer"},
                ]},
            ],
            "status": "completed",
            "usage": {},
        })
        assert deepseek_res.content == "answer"
        assert deepseek_res.reasoning_content == "think first"

    def test_incomplete_unknown_status_opaque_state_and_compaction(self):
        for reason, expected_finish_reason in (
            ("max_output_tokens", "length"),
            ("content_filter", "content_filter"),
        ):
            inc_res = parse_response_output(
                {
                    "output": [],
                    "status": "incomplete",
                    "incomplete_details": {"reason": reason},
                    "usage": {},
                },
                state_provider="openai:test",
                state_model="gpt-5.6",
                state_input_items=[{"role": "user", "content": "prompt"}],
            )
            assert inc_res.finish_reason == expected_finish_reason, f"reason={reason}"
            assert inc_res.provider_state is None

        unknown_res = parse_response_output(
            {"output": [], "status": "future_terminal_status", "usage": {}},
            state_provider="openai:test",
            state_model="gpt-5.6",
            state_input_items=[{"role": "user", "content": "prompt"}],
        )
        assert unknown_res.finish_reason == "stop"
        assert unknown_res.provider_state is None

        input_items = [{"role": "user", "content": "inspect the repo"}]
        output = [
            {
                "id": "rs_1",
                "type": "reasoning",
                "encrypted_content": "opaque-secret",
                "summary": [],
            },
            {
                "id": "future_1",
                "type": "future_item_type",
                "provider_field": {"nested": True},
            },
            {
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": "done"}],
            },
        ]
        opaque_res = parse_response_output(
            {"output": output, "status": "completed", "usage": {}},
            state_provider="openai:test",
            state_model="gpt-5.6",
            state_input_items=input_items,
        )
        assert opaque_res.provider_state is not None
        assert responses_state_items(opaque_res.provider_state) == [*input_items, *output]

        compacted = parse_response_output(
            {
                "output": [
                    {"type": "compaction", "encrypted_content": "opaque"},
                    {"type": "message", "role": "assistant", "content": "done"},
                ],
                "status": "completed",
                "usage": {},
            },
            state_provider="openai:test",
            state_model="gpt-5.6",
            state_input_items=[{"role": "user", "content": "old"}],
        )
        replayed = parse_response_output(
            {
                "output": [
                    {"type": "message", "role": "assistant", "content": "continued"},
                ],
                "status": "completed",
                "usage": {},
            },
            state_provider="openai:test",
            state_model="gpt-5.6",
            state_input_items=[
                {"type": "compaction", "encrypted_content": "opaque"},
            ],
        )
        assert compacted.provider_compaction_applied is True
        assert compacted.provider_compaction_state is not None
        assert compacted.provider_compaction_scope == "current_request"
        assert responses_state_items(compacted.provider_compaction_state) == [
            {"type": "compaction", "encrypted_content": "opaque"},
        ]
        assert replayed.provider_compaction_applied is False
        assert replayed.provider_compaction_state is None
        assert replayed.provider_compaction_scope is None


class TestResponsesConversationState:
    @pytest.mark.asyncio
    async def test_replay_sanitizes_reasoning_omits_item_ids_and_preserves_sdk_alias(self):
        # SDK tool alias survives capture and next-request replay
        alias_item = ResponseFunctionToolCall.model_validate({
            "type": "function_call",
            "id": "fc_alias",
            "call_id": "call_alias",
            "name": "lookup",
            "arguments": "{}",
            "async": True,
        })
        alias_events = [SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(status="completed", usage=None, output=[alias_item]),
        )]

        async def alias_stream():
            for event in alias_events:
                yield event

        capture = ResponsesStreamCapture()
        await consume_sdk_stream(alias_stream(), capture=capture)
        alias_state = build_responses_state(
            provider="fixture", model="fixture", input_items=[], output_items=capture.output_items,
        )
        _, alias_items, alias_replayed = prepare_responses_input(
            [], state=alias_state, provider="fixture", model="fixture",
        )
        assert alias_replayed
        assert alias_items[0]["async"] is True
        assert "async_" not in alias_items[0]

        # Replayed reasoning items omit unsupported status
        state = build_responses_state(
            provider="openai:test",
            model="gpt-5.6",
            input_items=[{"role": "user", "content": "previous"}],
            output_items=[{
                "type": "reasoning",
                "id": "rs_1",
                "status": None,
                "encrypted_content": "opaque",
            }],
        ).with_pending_messages([{"role": "user", "content": "continue"}])
        _, items, replayed = prepare_responses_input(
            [{"role": "user", "content": "current"}],
            state=state,
            provider="openai:test",
            model="gpt-5.6",
        )
        assert replayed is True
        reasoning_item = next(item for item in items if item.get("type") == "reasoning")
        assert "status" not in reasoning_item
        assert reasoning_item["encrypted_content"] == "opaque"

        # Fresh and pending conversions omit item ids
        pending_messages = [{
            "role": "assistant",
            "content": None,
            "tool_calls": [{
                "id": "call_1|fc_1",
                "function": {"name": "read_file", "arguments": "{}"},
            }],
        }]
        _, fresh_items, fresh_replayed = prepare_responses_input(
            pending_messages,
            state=None,
            provider="openai:test",
            model="gpt-5.6",
        )
        assert fresh_replayed is False
        assert fresh_items[0]["call_id"] == "call_1"
        assert "id" not in fresh_items[0]

        pending_state = build_responses_state(
            provider="openai:test",
            model="gpt-5.6",
            input_items=[{"role": "user", "content": "previous"}],
            output_items=[{"type": "message", "id": "msg_previous"}],
        ).with_pending_messages(pending_messages)
        _, pending_items, pending_replayed = prepare_responses_input(
            [{"role": "user", "content": "current"}],
            state=pending_state,
            provider="openai:test",
            model="gpt-5.6",
        )
        assert pending_replayed is True
        assert pending_items[1]["id"] == "msg_previous"
        assert pending_items[2]["call_id"] == "call_1"
        assert "id" not in pending_items[2]

        # DeepSeek rejects string content for both replayed and newly converted reasoning (#5214)
        ds_state = build_responses_state(
            provider="openai:test",
            model="deepseek-v4-flash",
            input_items=[
                {
                    "type": "reasoning",
                    "id": "rs_1",
                    "content": [{"type": "output_text", "text": "prior reasoning"}],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "prior answer"}],
                    "status": "completed",
                    "id": "msg_0",
                },
            ],
            output_items=[],
        ).with_pending_messages([
            {
                "role": "assistant",
                "reasoning_content": "think before acting",
                "content": "answer",
            },
            {"role": "user", "content": "audit the tools"},
        ])
        ds_instructions, ds_items, ds_replayed = prepare_responses_input(
            [
                {"role": "system", "content": "You are KITT."},
                {"role": "user", "content": "audit the tools"},
            ],
            state=ds_state,
            provider="openai:test",
            model="deepseek-v4-flash",
            preserve_reasoning=True,
        )
        assert ds_instructions == "You are KITT."
        assert ds_replayed is True
        reasoning_items = [item for item in ds_items if item.get("type") == "reasoning"]
        assert len(reasoning_items) == 2
        assert isinstance(reasoning_items[0]["content"], list)
        assert reasoning_items[0]["content"][0]["type"] == "output_text"
        assert isinstance(reasoning_items[1]["content"], list)
        assert reasoning_items[1]["content"][0]["type"] == "reasoning_text"

    def test_compaction_pruning_threshold_and_compatibility(self):
        pruned = build_responses_state(
            provider="openai:test",
            model="gpt-5.6",
            input_items=[
                {"type": "message", "role": "user", "content": "old"},
                {"type": "reasoning", "encrypted_content": "old-reasoning"},
            ],
            output_items=[
                {"type": "compaction", "encrypted_content": "compact"},
                {"type": "message", "role": "assistant", "content": "new"},
            ],
            usage=LLMUsage.reported(
                input_tokens=90,
                output_tokens=10,
                total_tokens=175,
            ),
        )
        assert responses_state_items(pruned) == [
            {"type": "compaction", "encrypted_content": "compact"},
            {"type": "message", "role": "assistant", "content": "new"},
        ]
        assert responses_state_context_tokens(pruned) == 175

        canonical_input = [
            {"type": "message", "role": "user", "content": "retained"},
            {"type": "compaction", "encrypted_content": "compact"},
        ]
        output = [{"type": "message", "role": "assistant", "content": "new"}]
        retained = build_responses_state(
            provider="openai:test",
            model="gpt-5.6",
            input_items=canonical_input,
            output_items=output,
        )
        assert responses_state_items(retained) == [*canonical_input, *output]

        for context_window, max_output, expected in (
            (200_000, 20_000, 180_000),
            (100_000, 30_000, 70_000),
            (0, 4_096, None),
        ):
            assert resolve_compact_threshold(context_window, max_output) == expected, (
                f"context_window={context_window}, max_output={max_output}"
            )

        error = TypeError("create() got an unexpected keyword argument 'context_management'")
        assert is_compaction_compatibility_error(error) is False
        assert is_compaction_compatibility_error(TypeError("unrelated argument")) is False

    def test_replay_exact_items_pending_messages_and_latest_system(self):
        prior_items = [
            {"role": "user", "content": "first"},
            {
                "type": "reasoning",
                "id": "rs_1",
                "encrypted_content": "opaque-secret",
            },
            {
                "type": "function_call",
                "id": "fc_1",
                "call_id": "call_1",
                "name": "read_file",
                "arguments": '{"path":"a.py"}',
            },
        ]
        state = build_responses_state(
            provider="openai:test",
            model="gpt-5.6",
            input_items=prior_items[:1],
            output_items=prior_items[1:],
        ).with_pending_messages([
            {
                "role": "tool",
                "tool_call_id": "call_1|fc_1",
                "content": "file contents",
            },
            {"role": "user", "content": "continue"},
        ])

        instructions, items, replayed = prepare_responses_input(
            [
                {"role": "system", "content": "current instructions"},
                {"role": "user", "content": "a lossy public transcript"},
            ],
            state=state,
            provider="openai:test",
            model="gpt-5.6",
        )
        assert instructions == "current instructions"
        assert replayed is True
        assert items[:3] == prior_items
        assert items[3] == {
            "type": "function_call_output",
            "call_id": "call_1",
            "output": "file contents",
        }
        assert items[4] == {
            "role": "user",
            "content": [{"type": "input_text", "text": "continue"}],
        }
        assert "lossy public transcript" not in str(items)

        for last_system, expected in (
            ("latest instructions", "latest instructions"),
            ([{"type": "text", "text": "not a string"}], ""),
        ):
            sys_state = build_responses_state(
                provider="openai:test",
                model="test-model",
                input_items=[{"role": "user", "content": "accepted"}],
                output_items=[],
            ).with_pending_messages([{"role": "user", "content": "new"}])
            messages = [
                {"role": "system", "content": "old instructions"},
                {"role": "user", "content": "historical"},
                {"role": "system", "content": last_system},
            ]

            sys_instructions, sys_items, sys_replayed = prepare_responses_input(
                messages, state=sys_state, provider="openai:test", model="test-model",
            )
            assert sys_replayed is True, f"last_system={last_system!r}"
            assert sys_instructions == expected
            assert sys_items == [
                {"role": "user", "content": "accepted"},
                {"role": "user", "content": [{"type": "input_text", "text": "new"}]},
            ]

            fallback_instructions, fallback_items, fallback_replayed = prepare_responses_input(
                messages, state=sys_state, provider="openai:other", model="test-model",
            )
            assert fallback_replayed is False
            assert (fallback_instructions, fallback_items) == convert_messages(messages)

    def test_state_observability_logs_counts_without_opaque_content(self):
        secret = "opaque-secret-that-must-not-be-logged"
        state = build_responses_state(
            provider=f"openai:https://example.test/?key={secret}",
            model=f"secret-model-{secret}",
            input_items=[{"role": "user", "content": secret}],
            output_items=[{"type": "reasoning", "encrypted_content": secret}],
        ).with_pending_messages([{"role": "user", "content": secret}])
        sink = StringIO()
        sink_id = logger.add(sink, level="DEBUG", format="{message}")
        try:
            prepare_responses_input(
                [{"role": "user", "content": secret}],
                state=state,
                provider=state.provider,
                model=state.model,
            )
            build_responses_state(
                provider=state.provider,
                model=state.model,
                input_items=[
                    {"role": "user", "content": secret},
                    {"type": "reasoning", "encrypted_content": secret},
                ],
                output_items=[
                    {"type": "compaction", "encrypted_content": secret},
                ],
            )
        finally:
            logger.remove(sink_id)

        log_text = sink.getvalue()
        assert "prior_items=2" in log_text
        assert "pending_messages=1" in log_text
        assert "dropped_items=2" in log_text
        assert secret not in log_text


class _SseResponse:
    def __init__(self, events: list[dict]):
        self._events = events

    async def aiter_lines(self):
        for event in self._events:
            yield f"data: {json.dumps(event)}"
            yield ""


class TestConsumeSse:
    @pytest.mark.asyncio
    async def test_bom_legacy_tuple_and_eof_errors(self):
        for prefix in ("", "\ufeff"):
            events = [
                {"type": "response.output_text.delta", "delta": "Hello "},
                {"type": "response.output_text.delta", "delta": "\ufeff世界"},
                {"type": "response.completed", "response": {"status": "completed"}},
            ]
            wire = prefix + "".join(
                f"data: {json.dumps(event, ensure_ascii=False)}\n\n" for event in events
            )
            response = httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=wire.encode("utf-8"),
            )
            deltas: list[str] = []

            async def on_delta(delta: str, target: list[str] = deltas) -> None:
                target.append(delta)

            content, tool_calls, finish_reason, _, _ = await consume_sse_with_reasoning(
                response, on_content_delta=on_delta,
            )
            assert content == "Hello \ufeff世界", f"prefix={prefix!r}"
            assert deltas == ["Hello ", "\ufeff世界"]
            assert tool_calls == []
            assert finish_reason == "stop"

        for event_type in ("response.output_text.delta", "response.refusal.delta"):
            with pytest.raises(ConnectionError, match="terminal response event"):
                await consume_sse_with_reasoning(
                    _SseResponse([{"type": event_type, "delta": "partial"}]),
                )

        legacy_response = _SseResponse([
            {"type": "response.output_text.delta", "delta": "hi"},
            {"type": "response.completed", "response": {"status": "completed"}},
        ])
        content, tool_calls, finish_reason = await consume_sse(legacy_response)
        assert content == "hi"
        assert tool_calls == []
        assert finish_reason == "stop"

    @pytest.mark.asyncio
    async def test_refusal_reconciliation_and_non_replayable_finish(self):
        refusal = "First and second sentence. Done-only. Terminal suffix."
        terminal_response = {
            "status": "completed",
            "output": [{
                "type": "message",
                "id": "msg_2",
                "role": "assistant",
                "content": [{"type": "refusal", "refusal": refusal}],
            }],
        }
        response = _SseResponse([
            {"type": "response.refusal.delta", "item_id": "msg_1", "content_index": 0, "delta": "First"},
            {"type": "response.refusal.delta", "item_id": "msg_1", "content_index": 1, "delta": " and second"},
            {"type": "response.refusal.done", "item_id": "msg_1", "content_index": 0, "refusal": "First"},
            {"type": "response.refusal.done", "item_id": "msg_1", "content_index": 1, "refusal": " and second sentence."},
            {"type": "response.refusal.done", "item_id": "msg_2", "content_index": 0, "refusal": " Done-only."},
            {"type": "response.refusal.delta", "item_id": "msg_2", "content_index": 1, "delta": " Terminal"},
            {"type": "response.completed", "response": terminal_response},
        ])
        capture = ResponsesStreamCapture()
        deltas: list[str] = []

        async def on_content(delta: str) -> None:
            deltas.append(delta)

        content, _, finish_reason, _, _ = await consume_sse_with_reasoning(
            response, on_content_delta=on_content, capture=capture,
        )
        assert content == refusal
        assert deltas == [
            "First",
            " and second",
            " sentence.",
            " Done-only.",
            " Terminal",
            " suffix.",
        ]
        assert finish_reason == "refusal"
        assert capture.completed is True
        assert is_replayable_finish_reason(finish_reason) is False

        simple_refusal = "I can’t help with that request."
        simple_terminal = {
            "status": "completed",
            "output": [{
                "type": "message",
                "id": "msg_1",
                "role": "assistant",
                "content": [{"type": "refusal", "refusal": simple_refusal}],
            }],
        }
        for source in ("events", "terminal"):
            events = (
                [
                    {"type": "response.refusal.done", "refusal": simple_refusal},
                    {"type": "response.completed", "response": {"status": "completed"}},
                ]
                if source == "events"
                else [{"type": "response.completed", "response": simple_terminal}]
            )
            src_capture = ResponsesStreamCapture()
            src_deltas: list[str] = []

            async def on_src_content(delta: str, target: list[str] = src_deltas) -> None:
                target.append(delta)

            src_content, _, src_finish, _, _ = await consume_sse_with_reasoning(
                _SseResponse(events),
                on_content_delta=on_src_content,
                capture=src_capture,
            )
            assert src_content == simple_refusal, f"source={source}"
            assert src_deltas == [simple_refusal]
            assert src_finish == "refusal"
            assert src_capture.completed is True
            assert is_replayable_finish_reason(src_finish) is False

    @pytest.mark.asyncio
    async def test_reasoning_summary_and_text_streams(self):
        # Reasoning summary delta across indices
        deltas: list[str] = []

        async def on_reasoning(delta: str) -> None:
            deltas.append(delta)

        content, tool_calls, finish_reason, usage, reasoning = await consume_sse_with_reasoning(
            _SseResponse([
                {"type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "summary_index": 0, "delta": "thinking "},
                {"type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "summary_index": 0, "delta": "briefly"},
                {"type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "summary_index": 1, "delta": "Checking result"},
                {"type": "response.output_text.delta", "delta": "answer"},
                {"type": "response.completed", "response": {"status": "completed"}},
            ]),
            on_reasoning_delta=on_reasoning,
        )
        assert content == "answer"
        assert tool_calls == []
        assert finish_reason == "stop"
        assert usage is None
        assert reasoning == "thinking briefly\nChecking result"
        assert deltas == ["thinking ", "briefly", "\nChecking result"]

        # Reasoning summary from completed response
        _, _, _, _, completed_reasoning = await consume_sse_with_reasoning(_SseResponse([
            {
                "type": "response.completed",
                "response": {
                    "status": "completed",
                    "output": [
                        {"type": "reasoning", "summary": [
                            {"type": "summary_text", "text": "cached"},
                            {"type": "summary_text", "text": "summary"},
                        ]},
                    ],
                },
            },
        ]))
        assert completed_reasoning == "cached\nsummary"

        # Reasoning summary from done item
        deltas.clear()
        _, _, _, _, done_item_reasoning = await consume_sse_with_reasoning(
            _SseResponse([
                {
                    "type": "response.output_item.done",
                    "item": {
                        "type": "reasoning",
                        "summary": [{"type": "summary_text", "text": "done summary"}],
                    },
                },
                {"type": "response.completed", "response": {"status": "completed", "output": []}},
            ]),
            on_reasoning_delta=on_reasoning,
        )
        assert done_item_reasoning == "done summary"
        assert deltas == ["done summary"]

        # Reasoning summary part done
        _, _, _, _, part_reasoning = await consume_sse_with_reasoning(_SseResponse([
            {
                "type": "response.reasoning_summary_part.done",
                "part": {"type": "summary_text", "text": "part summary"},
            },
            {"type": "response.completed", "response": {"status": "completed"}},
        ]))
        assert part_reasoning == "part summary"

        # Reasoning text streamed with deltas + done
        deltas.clear()
        _, _, _, _, streamed_reasoning = await consume_sse_with_reasoning(
            _SseResponse([
                {"type": "response.reasoning_text.delta", "delta": "step 1 "},
                {"type": "response.reasoning_text.delta", "delta": "step 2"},
                {"type": "response.reasoning_text.done", "text": "step 1 step 2"},
                {"type": "response.completed", "response": {"status": "completed", "output": []}},
            ]),
            on_reasoning_delta=on_reasoning,
        )
        assert streamed_reasoning == "step 1 step 2"
        assert deltas == ["step 1 ", "step 2"]

        # Reasoning text done without prior deltas
        deltas.clear()
        _, _, _, _, done_only_reasoning = await consume_sse_with_reasoning(
            _SseResponse([
                {"type": "response.reasoning_text.done", "text": "final reasoning"},
                {"type": "response.completed", "response": {"status": "completed", "output": []}},
            ]),
            on_reasoning_delta=on_reasoning,
        )
        assert done_only_reasoning == "final reasoning"
        assert deltas == ["final reasoning"]

    @pytest.mark.asyncio
    async def test_capture_completed_fallback_incomplete_and_interrupted(self):
        # Commits exact items after completed event
        output = [
            {"type": "reasoning", "id": "rs_1", "encrypted_content": "opaque-secret"},
            {"type": "future_item_type", "id": "future_1", "value": 7},
        ]
        capture = ResponsesStreamCapture()
        await consume_sse_with_reasoning(
            _SseResponse([
                {"type": "response.output_item.done", "output_index": 0, "item": output[0]},
                {"type": "response.output_item.done", "output_index": 1, "item": output[1]},
                {"type": "response.completed", "response": {"status": "completed", "output": output}},
            ]),
            capture=capture,
        )
        assert capture.completed is True
        assert capture.output_items == output

        # Keeps done items when completed output is empty
        done_output = [
            {"type": "reasoning", "id": "rs_1", "encrypted_content": "opaque-secret", "summary": []},
            {
                "type": "function_call",
                "id": "fc_1",
                "call_id": "call_1",
                "name": "read_file",
                "arguments": '{"path":"weather/SKILL.md"}',
            },
        ]
        fallback_capture = ResponsesStreamCapture()
        await consume_sse_with_reasoning(
            _SseResponse(
                [
                    {"type": "response.output_item.done", "output_index": index, "item": item}
                    for index, item in enumerate(done_output)
                ]
                + [{"type": "response.completed", "response": {"status": "completed", "output": []}}],
            ),
            capture=fallback_capture,
        )
        assert fallback_capture.completed is True
        assert fallback_capture.output_items == done_output

        # Incomplete event commits capture & usage
        for reason, expected_finish_reason in (
            ("max_output_tokens", "length"),
            ("content_filter", "content_filter"),
        ):
            inc_output = [{
                "type": "message",
                "id": "msg_1",
                "status": "incomplete",
                "content": [{"type": "output_text", "text": "partial"}],
            }]
            terminal_response = {
                "id": "resp_1",
                "status": "incomplete",
                "incomplete_details": {"reason": reason},
                "output": inc_output,
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
            }
            inc_capture = ResponsesStreamCapture()
            content, _, finish_reason, usage, _ = await consume_sse_with_reasoning(
                _SseResponse([
                    {"type": "response.output_text.delta", "delta": "partial"},
                    {"type": "response.incomplete", "response": terminal_response},
                ]),
                capture=inc_capture,
            )
            assert content == "partial", f"reason={reason}"
            assert finish_reason == expected_finish_reason
            assert usage == LLMUsage.reported(input_tokens=10, output_tokens=5)
            assert inc_capture.completed is True
            assert inc_capture.response == terminal_response
            assert inc_capture.output_items == inc_output

        # Interrupted stream raises and does not commit
        interrupted_capture = ResponsesStreamCapture()
        with pytest.raises(ConnectionError, match="terminal response event"):
            await consume_sse_with_reasoning(
                _SseResponse([{
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {"type": "reasoning", "id": "rs_1", "encrypted_content": "opaque-secret"},
                }]),
                capture=interrupted_capture,
            )
        assert interrupted_capture.completed is False

    @pytest.mark.asyncio
    async def test_usage_normalization_and_tool_call_callbacks(self):
        # Raw SSE usage extracted
        _, _, _, raw_usage, _ = await consume_sse_with_reasoning(_SseResponse([{
            "type": "response.completed",
            "response": {
                "status": "completed",
                "usage": {
                    "input_tokens": 10,
                    "input_tokens_details": {"cached_tokens": 8, "cache_write_tokens": 0},
                    "output_tokens": 5,
                    "total_tokens": 15,
                },
            },
        }]))
        assert raw_usage == LLMUsage.reported(
            input_tokens=10,
            output_tokens=5,
            cache_read_tokens=8,
            cache_write_tokens=0,
        )

        # Stream and non-stream share usage normalization
        for cache_write, expected_cache in ((7, (0, 7)), (16, (None, None))):
            terminal = {
                "status": "completed",
                "output": [],
                "usage": {
                    "input_tokens": 15,
                    "input_tokens_details": {"cached_tokens": 0, "cache_write_tokens": cache_write},
                    "output_tokens": 18,
                    "total_tokens": 175,
                },
            }
            non_stream = parse_response_output(terminal).usage
            _, _, _, streamed, _ = await consume_sse_with_reasoning(
                _SseResponse([{"type": "response.completed", "response": terminal}]),
            )
            sdk_response = SimpleNamespace(**terminal)
            sdk_response.usage = SimpleNamespace(
                input_tokens=15,
                input_tokens_details=SimpleNamespace(
                    cached_tokens=0,
                    cache_write_tokens=cache_write,
                ),
                output_tokens=18,
                total_tokens=175,
            )

            async def sdk_stream(resp=sdk_response):
                yield SimpleNamespace(type="response.completed", response=resp)

            _, _, _, sdk_streamed, _ = await consume_sdk_stream(sdk_stream())
            expected = LLMUsage.reported(
                input_tokens=15,
                output_tokens=18,
                total_tokens=175,
                cache_read_tokens=expected_cache[0],
                cache_write_tokens=expected_cache[1],
            )
            assert non_stream == streamed == sdk_streamed == expected, f"cache_write={cache_write}"

        # Missing usage is not explicit zero usage
        missing = parse_response_output({"status": "completed", "output": []})
        explicit_zero = parse_response_output({
            "status": "completed",
            "output": [],
            "usage": {"input_tokens": 0, "output_tokens": 0},
        })
        assert missing.usage is None
        assert explicit_zero.usage == LLMUsage.reported(input_tokens=0, output_tokens=0)

        # Tool call done arguments callback
        tc_deltas: list[dict] = []

        async def cb(delta: dict) -> None:
            tc_deltas.append(delta)

        await consume_sse_with_reasoning(
            _SseResponse([
                {
                    "type": "response.output_item.added",
                    "item": {
                        "type": "function_call",
                        "call_id": "c1",
                        "id": "fc1",
                        "name": "write_file",
                        "arguments": "",
                    },
                },
                {
                    "type": "response.function_call_arguments.done",
                    "call_id": "c1",
                    "arguments": '{"path":"a.txt","content":"hello\\n"}',
                },
                {
                    "type": "response.output_item.done",
                    "item": {
                        "type": "function_call",
                        "call_id": "c1",
                        "id": "fc1",
                        "name": "write_file",
                        "arguments": '{"path":"a.txt","content":"hello\\n"}',
                    },
                },
                {"type": "response.completed", "response": {"status": "completed"}},
            ]),
            on_tool_call_delta=cb,
        )
        assert tc_deltas == [
            {"call_id": "c1", "name": "write_file", "arguments_delta": ""},
            {
                "call_id": "c1",
                "name": "write_file",
                "arguments": '{"path":"a.txt","content":"hello\\n"}',
            },
        ]

        # Falsy non-object tool arguments preserved
        for arguments in ([], False, 0):
            _, tool_calls, _, _, _ = await consume_sse_with_reasoning(_SseResponse([
                {
                    "type": "response.output_item.added",
                    "item": {"type": "function_call", "call_id": "c1", "id": "fc1", "name": "f", "arguments": ""},
                },
                {
                    "type": "response.output_item.done",
                    "item": {"type": "function_call", "call_id": "c1", "id": "fc1", "name": "f", "arguments": arguments},
                },
                {"type": "response.completed", "response": {"status": "completed"}},
            ]))
            assert tool_calls[0].arguments == arguments, f"arguments={arguments!r}"
            assert type(tool_calls[0].arguments) is type(arguments)


class TestConsumeSdkStream:
    @staticmethod
    async def _as_stream(events):
        for event in events:
            yield event

    @pytest.mark.asyncio
    async def test_text_deltas_usage_eof_and_error_events(self):
        for event_type in ("response.output_text.delta", "response.refusal.delta"):
            with pytest.raises(ConnectionError, match="terminal response event"):
                await consume_sdk_stream(
                    self._as_stream([SimpleNamespace(type=event_type, delta="partial")]),
                )

        # Text stream + content delta callback
        deltas: list[str] = []

        async def on_delta(text: str) -> None:
            deltas.append(text)

        resp_obj = MagicMock(status="completed", usage=None, output=[])
        content, tool_calls, finish_reason, _, _ = await consume_sdk_stream(
            self._as_stream([
                MagicMock(type="response.output_text.delta", delta="Hello"),
                MagicMock(type="response.output_text.delta", delta=" world"),
                MagicMock(type="response.completed", response=resp_obj),
            ]),
            on_content_delta=on_delta,
        )
        assert content == "Hello world"
        assert deltas == ["Hello", " world"]
        assert tool_calls == []
        assert finish_reason == "stop"

        # Usage extracted
        usage_obj = SimpleNamespace(
            input_tokens=10,
            input_tokens_details=SimpleNamespace(cached_tokens=8),
            output_tokens=5,
            total_tokens=15,
        )
        _, _, _, usage, _ = await consume_sdk_stream(self._as_stream([
            SimpleNamespace(
                type="response.completed",
                response=SimpleNamespace(status="completed", usage=usage_obj, output=[]),
            ),
        ]))
        assert usage == LLMUsage.reported(input_tokens=10, output_tokens=5, cache_read_tokens=8)

        # Error and failed events raise RuntimeError
        for ev_type, err_msg in (("error", "rate_limit_exceeded"), ("response.failed", "server_error")):
            with pytest.raises(RuntimeError, match=f"Response failed.*{err_msg}"):
                await consume_sdk_stream(self._as_stream([MagicMock(type=ev_type, error=err_msg)]))

    @pytest.mark.asyncio
    async def test_refusal_reconciliation_and_non_replayable_finish(self):
        refusal = "First and second sentence. Done-only. Terminal suffix."
        terminal_response = {
            "status": "completed",
            "output": [{
                "type": "message",
                "id": "msg_2",
                "role": "assistant",
                "content": [{"type": "refusal", "refusal": refusal}],
            }],
        }
        resp_obj = MagicMock(status="completed", usage=None, output=[])
        resp_obj.model_dump.return_value = terminal_response
        capture = ResponsesStreamCapture()
        deltas: list[str] = []

        async def on_content(delta: str) -> None:
            deltas.append(delta)

        content, _, finish_reason, _, _ = await consume_sdk_stream(
            self._as_stream([
                MagicMock(type="response.refusal.delta", item_id="msg_1", content_index=0, delta="First"),
                MagicMock(type="response.refusal.delta", item_id="msg_1", content_index=1, delta=" and second"),
                MagicMock(type="response.refusal.done", item_id="msg_1", content_index=0, refusal="First"),
                MagicMock(type="response.refusal.done", item_id="msg_1", content_index=1, refusal=" and second sentence."),
                MagicMock(type="response.refusal.done", item_id="msg_2", content_index=0, refusal=" Done-only."),
                MagicMock(type="response.refusal.delta", item_id="msg_2", content_index=1, delta=" Terminal"),
                MagicMock(type="response.completed", response=resp_obj),
            ]),
            on_content_delta=on_content,
            capture=capture,
        )
        assert content == refusal
        assert deltas == [
            "First",
            " and second",
            " sentence.",
            " Done-only.",
            " Terminal",
            " suffix.",
        ]
        assert finish_reason == "refusal"
        assert capture.completed is True
        assert is_replayable_finish_reason(finish_reason) is False

        simple_refusal = "I can’t help with that request."
        simple_resp = MagicMock(status="completed", usage=None, output=[])
        simple_resp.model_dump.return_value = {
            "status": "completed",
            "output": [{
                "type": "message",
                "id": "msg_1",
                "role": "assistant",
                "content": [{"type": "refusal", "refusal": simple_refusal}],
            }],
        }
        for source in ("events", "terminal"):
            events = (
                [
                    MagicMock(type="response.refusal.done", refusal=simple_refusal),
                    MagicMock(type="response.completed", response={"status": "completed"}),
                ]
                if source == "events"
                else [MagicMock(type="response.completed", response=simple_resp)]
            )
            src_capture = ResponsesStreamCapture()
            src_deltas: list[str] = []

            async def on_src_content(delta: str, target: list[str] = src_deltas) -> None:
                target.append(delta)

            src_content, _, src_finish, _, _ = await consume_sdk_stream(
                self._as_stream(events),
                on_content_delta=on_src_content,
                capture=src_capture,
            )
            assert src_content == simple_refusal, f"source={source}"
            assert src_deltas == [simple_refusal]
            assert src_finish == "refusal"
            assert src_capture.completed is True
            assert is_replayable_finish_reason(src_finish) is False

    @pytest.mark.asyncio
    async def test_hosted_web_search_tool_calls_callbacks_and_malformed_args(self):
        # Hosted web search lifecycle streamed as tool progress
        search_added = SimpleNamespace(
            type="web_search_call",
            id="ws_1",
            status="in_progress",
            action=SimpleNamespace(type="search"),
        )
        search_done = SimpleNamespace(
            type="web_search_call",
            id="ws_1",
            status="completed",
            action=SimpleNamespace(
                type="search",
                queries=["nanobot DeepSeek", "nanobot latest release"],
                sources=[
                    SimpleNamespace(
                        title="DeepSeek Responses API",
                        url="https://api-docs.deepseek.com/guides/responses_api/",
                    ),
                ],
            ),
        )
        tool_events: list[dict] = []

        async def on_tool_event(event: dict) -> None:
            tool_events.append(event)

        await consume_sdk_stream(
            self._as_stream([
                SimpleNamespace(type="response.output_item.added", output_index=0, item=search_added),
                SimpleNamespace(type="response.web_search_call.searching", item_id="ws_1", output_index=0),
                SimpleNamespace(type="response.web_search_call.completed", item_id="ws_1", output_index=0),
                SimpleNamespace(type="response.output_item.done", output_index=0, item=search_done),
                SimpleNamespace(
                    type="response.completed",
                    response=SimpleNamespace(status="completed", usage=None, output=[search_done]),
                ),
            ]),
            on_tool_call_delta=on_tool_event,
        )
        assert tool_events == [
            {
                "kind": "hosted_tool",
                "phase": "start",
                "call_id": "ws_1",
                "name": "web_search",
                "arguments": {},
                "result": None,
            },
            {
                "kind": "hosted_tool",
                "phase": "end",
                "call_id": "ws_1",
                "name": "web_search",
                "arguments": {"query": "nanobot DeepSeek\nnanobot latest release"},
                "result": {
                    "status": "completed",
                    "sources": [{
                        "title": "DeepSeek Responses API",
                        "url": "https://api-docs.deepseek.com/guides/responses_api/",
                    }],
                },
            },
        ]

        # Tool call stream with delta callbacks
        item_added = MagicMock(type="function_call", call_id="c1", id="fc1", arguments="")
        item_added.name = "write_file"
        item_done = MagicMock(
            type="function_call",
            call_id="c1",
            id="fc1",
            arguments='{"path":"a.txt","content":"hello\\n"}',
        )
        item_done.name = "write_file"
        resp_obj = MagicMock(status="completed", usage=None, output=[])
        tc_deltas: list[dict] = []

        async def on_tc_delta(delta: dict) -> None:
            tc_deltas.append(delta)

        content, tool_calls, _, _, _ = await consume_sdk_stream(
            self._as_stream([
                MagicMock(type="response.output_item.added", item=item_added),
                MagicMock(type="response.function_call_arguments.delta", call_id="c1", delta='{"path":"a.txt","content":"'),
                MagicMock(type="response.function_call_arguments.delta", call_id="c1", delta='hello\\n'),
                MagicMock(type="response.function_call_arguments.done", call_id="c1", arguments='{"path":"a.txt","content":"hello\\n"}'),
                MagicMock(type="response.output_item.done", item=item_done),
                MagicMock(type="response.completed", response=resp_obj),
            ]),
            on_tool_call_delta=on_tc_delta,
        )
        assert content == ""
        assert len(tool_calls) == 1
        assert tool_calls[0].name == "write_file"
        assert tool_calls[0].arguments == {"path": "a.txt", "content": "hello\n"}
        assert tc_deltas == [
            {"call_id": "c1", "name": "write_file", "arguments_delta": ""},
            {"call_id": "c1", "name": "write_file", "arguments_delta": '{"path":"a.txt","content":"'},
            {"call_id": "c1", "name": "write_file", "arguments_delta": "hello\\n"},
            {"call_id": "c1", "name": "write_file", "arguments": '{"path":"a.txt","content":"hello\\n"}'},
        ]

        # Tool call done item callback without argument deltas
        tc_deltas.clear()
        late_done = MagicMock(
            type="function_call",
            call_id="c1",
            id="fc1",
            arguments='{"path":"late.txt","content":"done\\n"}',
        )
        late_done.name = "write_file"
        await consume_sdk_stream(
            self._as_stream([
                MagicMock(type="response.output_item.added", item=item_added),
                MagicMock(type="response.output_item.done", item=late_done),
                MagicMock(type="response.completed", response=resp_obj),
            ]),
            on_tool_call_delta=on_tc_delta,
        )
        assert tc_deltas == [
            {"call_id": "c1", "name": "write_file", "arguments_delta": ""},
            {"call_id": "c1", "name": "write_file", "arguments": '{"path":"late.txt","content":"done\\n"}'},
        ]

        # Falsy non-object tool arguments preserved
        for arguments in ([], False, 0):
            f_added = MagicMock(type="function_call", call_id="c1", id="fc1", arguments="")
            f_added.name = "f"
            f_done = MagicMock(type="function_call", call_id="c1", id="fc1")
            f_done.name = "f"
            f_done.arguments = arguments
            _, falsy_calls, _, _, _ = await consume_sdk_stream(self._as_stream([
                MagicMock(type="response.output_item.added", item=f_added),
                MagicMock(type="response.output_item.done", item=f_done),
                MagicMock(type="response.completed", response=resp_obj),
            ]))
            assert falsy_calls[0].arguments == arguments, f"arguments={arguments!r}"
            assert type(falsy_calls[0].arguments) is type(arguments)

        # Malformed tool arguments logged
        bad_added = MagicMock(type="function_call", call_id="c1", id="fc1", arguments="")
        bad_added.name = "f"
        bad_done = MagicMock(type="function_call", call_id="c1", id="fc1", arguments="{bad")
        bad_done.name = "f"
        with patch("nanobot.providers.openai_responses.parsing.logger") as mock_logger:
            _, bad_calls, _, _, _ = await consume_sdk_stream(self._as_stream([
                MagicMock(type="response.output_item.added", item=bad_added),
                MagicMock(type="response.function_call_arguments.done", call_id="c1", arguments="{bad"),
                MagicMock(type="response.output_item.done", item=bad_done),
                MagicMock(type="response.completed", response=resp_obj),
            ]))
        assert bad_calls[0].arguments == "{bad"
        mock_logger.warning.assert_called_once()
        assert "Failed to parse tool call arguments" in str(mock_logger.warning.call_args)

    @pytest.mark.asyncio
    async def test_incomplete_event_and_reasoning_streams(self):
        for reason, expected_finish_reason in (
            ("max_output_tokens", "length"),
            ("content_filter", "content_filter"),
        ):
            output = [{
                "type": "message",
                "id": "msg_1",
                "status": "incomplete",
                "content": [{"type": "output_text", "text": "partial"}],
            }]
            usage_obj = MagicMock(input_tokens=10, output_tokens=5, total_tokens=15)
            terminal_response = {
                "id": "resp_1",
                "status": "incomplete",
                "incomplete_details": {"reason": reason},
                "output": output,
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
            }
            resp_obj = MagicMock(status="incomplete", usage=usage_obj, output=[MagicMock(type="message")])
            resp_obj.model_dump.return_value = terminal_response
            capture = ResponsesStreamCapture()

            content, _, finish_reason, usage, _ = await consume_sdk_stream(
                self._as_stream([
                    MagicMock(type="response.output_text.delta", delta="partial"),
                    MagicMock(type="response.incomplete", response=resp_obj),
                ]),
                capture=capture,
            )
            assert content == "partial", f"reason={reason}"
            assert finish_reason == expected_finish_reason
            assert usage == LLMUsage.reported(input_tokens=10, output_tokens=5)
            assert capture.completed is True
            assert capture.response == terminal_response
            assert capture.output_items == output

        # Summary reasoning extracted
        summary_item = MagicMock(type="summary_text", text="thinking...")
        reasoning_item = MagicMock(type="reasoning", summary=[summary_item])
        _, _, _, _, summary_reasoning = await consume_sdk_stream(self._as_stream([
            MagicMock(
                type="response.completed",
                response=MagicMock(status="completed", usage=None, output=[reasoning_item]),
            ),
        ]))
        assert summary_reasoning == "thinking..."

        # DeepSeek reasoning text streamed
        emitted: list[str] = []

        async def on_reasoning_delta(delta: str) -> None:
            emitted.append(delta)

        _, _, _, _, ds_reasoning = await consume_sdk_stream(
            self._as_stream([
                MagicMock(type="response.reasoning_text.delta", delta="step 1 "),
                MagicMock(type="response.reasoning_text.delta", delta="step 2"),
                MagicMock(type="response.reasoning_text.done", text="step 1 step 2"),
                SimpleNamespace(
                    type="response.completed",
                    response=SimpleNamespace(status="completed", usage=None, output=[]),
                ),
            ]),
            on_reasoning_delta=on_reasoning_delta,
        )
        assert ds_reasoning == "step 1 step 2"
        assert emitted == ["step 1 ", "step 2"]
