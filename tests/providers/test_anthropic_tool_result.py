"""Tests for AnthropicProvider._tool_result_block image_url conversion.

Regression for: tool results containing OpenAI-format image_url blocks
(e.g. from read_file on an image file, via build_image_content_blocks)
were passed to Anthropic unconverted, causing silent image drops with a
"Non-transient LLM error with image content, retrying without images"
warning.

Also tests that bare dicts without a "type" field are coerced to text
blocks, fixing Anthropic "content.0.type: Field required" rejections (#3993).
"""

from types import SimpleNamespace

from nanobot.providers.anthropic_provider import AnthropicProvider


def test_tool_result_block_and_content_coercion():
    """image_url blocks translate to Anthropic image blocks, strings pass through,
    typeless dicts/values coerce to text blocks, and malformed tool args repair."""
    # List tool_result with image_url + sibling text block
    list_block = AnthropicProvider._tool_result_block({
        "role": "tool",
        "tool_call_id": "call_1",
        "content": [
            {
                "type": "image_url",
                "image_url": {"url": "data:image/png;base64,AAAA"},
                "_meta": {"path": "/tmp/x.png"},
            },
            {"type": "text", "text": "(Image file: /tmp/x.png)"},
        ],
    })
    assert list_block["type"] == "tool_result"
    assert list_block["tool_use_id"] == "call_1"
    content = list_block["content"]
    assert isinstance(content, list)
    assert content[0] == {
        "type": "image",
        "source": {
            "type": "base64",
            "media_type": "image/png",
            "data": "AAAA",
        },
    }
    assert content[1] == {"type": "text", "text": "(Image file: /tmp/x.png)"}

    # Plain string tool_result content passes through unchanged
    str_block = AnthropicProvider._tool_result_block({
        "role": "tool",
        "tool_call_id": "call_2",
        "content": "plain tool output",
    })
    assert str_block["type"] == "tool_result"
    assert str_block["tool_use_id"] == "call_2"
    assert str_block["content"] == "plain tool output"

    # Bare dicts and non-dict typeless items in user content coerce to text blocks (#3993)
    user_dict = AnthropicProvider._convert_user_content([
        {"foo": "bar"},
        {"type": "text", "text": "ok"},
    ])
    assert user_dict[0] == {"type": "text", "text": '{"foo": "bar"}'}
    assert user_dict[1] == {"type": "text", "text": "ok"}

    user_mixed = AnthropicProvider._convert_user_content([
        42,
        {"key": "val"},
    ])
    assert user_mixed[0] == {"type": "text", "text": "42"}
    assert user_mixed[1] == {"type": "text", "text": '{"key": "val"}'}

    # Assistant typeless dict coerces to JSON text block
    assistant_blocks = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": [{"answer": "ok", "count": 2}],
    })
    assert assistant_blocks == [{"type": "text", "text": '{"answer": "ok", "count": 2}'}]

    # Assistant history tool arguments are repaired
    repaired = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": None,
        "tool_calls": [{
            "id": "toolu_1",
            "function": {"name": "read_file", "arguments": '{path:"foo.txt"}'},
        }],
    })
    assert repaired[0]["type"] == "tool_use"
    assert repaired[0]["input"] == {"path": "foo.txt"}


def test_anthropic_tool_id_sanitization_and_collision_avoidance():
    # Invalid characters are sanitized identically across tool_use and tool_result
    blocks = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": None,
        "tool_calls": [{
            "id": "call_abc|rs.same",
            "function": {"name": "read_file", "arguments": "{}"},
        }],
    })
    result = AnthropicProvider._tool_result_block({
        "role": "tool",
        "tool_call_id": "call_abc|rs.same",
        "content": "ok",
    })
    tool_id = blocks[0]["id"]
    assert tool_id == result["tool_use_id"]
    assert tool_id != "call_abc|rs.same"
    assert all(ch.isalnum() or ch in "_-" for ch in tool_id)

    # Distinct invalid IDs that differ only in punctuation avoid collisions
    colliding = AnthropicProvider._assistant_blocks({
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {"id": "call.a", "function": {"name": "a", "arguments": "{}"}},
            {"id": "call|a", "function": {"name": "b", "arguments": "{}"}},
        ],
    })
    ids = [block["id"] for block in colliding if block["type"] == "tool_use"]
    assert len(ids) == len(set(ids)) == 2
    assert all(all(ch.isalnum() or ch in "_-" for ch in tid) for tid in ids)


def test_anthropic_duplicate_tool_id_remapping():
    # Duplicate history tool_use/tool_result IDs are deterministically remapped in _convert_messages
    provider = AnthropicProvider.__new__(AnthropicProvider)
    _system, messages = provider._convert_messages([
        {"role": "user", "content": "check both files"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "toolu_same",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"a.txt"}'},
                },
                {
                    "id": "toolu_same",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'},
                },
            ],
        },
        {"role": "tool", "tool_call_id": "toolu_same", "name": "read_file", "content": "a"},
        {"role": "tool", "tool_call_id": "toolu_same", "name": "read_file", "content": "b"},
    ])
    tool_uses = [
        block
        for block in messages[1]["content"]
        if isinstance(block, dict) and block.get("type") == "tool_use"
    ]
    tool_results = [
        block
        for block in messages[2]["content"]
        if isinstance(block, dict) and block.get("type") == "tool_result"
    ]
    tool_use_ids = [block["id"] for block in tool_uses]
    tool_result_ids = [block["tool_use_id"] for block in tool_results]

    assert len(tool_use_ids) == 2
    assert tool_use_ids[0] == "toolu_same"
    assert tool_use_ids[1] == "toolu_same__dedupe_2"
    assert tool_result_ids == tool_use_ids
    assert tool_uses[0]["input"] == {"path": "a.txt"}
    assert tool_uses[1]["input"] == {"path": "b.txt"}

    # Duplicate tool_use IDs in provider response are remapped in _parse_response
    response = SimpleNamespace(
        content=[
            SimpleNamespace(
                type="tool_use",
                id="toolu_same",
                name="read_file",
                input={"path": "a.txt"},
            ),
            SimpleNamespace(
                type="tool_use",
                id="toolu_same",
                name="read_file",
                input={"path": "b.txt"},
            ),
        ],
        stop_reason="tool_use",
        usage=None,
    )
    parsed = AnthropicProvider._parse_response(response)
    assert len(parsed.tool_calls) == 2
    assert parsed.tool_calls[0].id == "toolu_same"
    assert parsed.tool_calls[0].arguments == {"path": "a.txt"}
    assert parsed.tool_calls[1].id != "toolu_same"
    assert parsed.tool_calls[1].id.startswith("toolu_")
    assert parsed.tool_calls[1].arguments == {"path": "b.txt"}
