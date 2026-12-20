from nanobot.providers.anthropic_provider import AnthropicProvider


class TestMergeConsecutive:

    def test_alternation_consecutive_and_trailing_assistant(self):
        # Basic alternation preserved
        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "bye"},
        ])
        assert len(result) == 3
        assert [m["role"] for m in result] == ["user", "assistant", "user"]

        # Consecutive same-role merged and trailing assistant stripped
        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "a"},
            {"role": "user", "content": "b"},
            {"role": "assistant", "content": "reply"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"

        # Single trailing assistant stripped
        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "hello"

        # Multiple trailing assistants stripped
        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "a"},
            {"role": "user", "content": "ok"},
            {"role": "assistant", "content": "b"},
            {"role": "assistant", "content": "c"},
        ])
        assert len(result) == 3
        assert result[-1]["role"] == "user"
        assert result[-1]["content"] == "ok"

        # Empty and single user message edge cases
        assert AnthropicProvider._merge_consecutive([]) == []
        single = AnthropicProvider._merge_consecutive([{"role": "user", "content": "hi"}])
        assert len(single) == 1

    def test_assistant_only_and_leading_assistant_rules(self):
        # Single assistant rerouted to user
        result = AnthropicProvider._merge_consecutive([{"role": "assistant", "content": "hi"}])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "hi"

        # All consecutive assistants collapse then rerouted as user turn
        result = AnthropicProvider._merge_consecutive([
            {"role": "assistant", "content": "a"},
            {"role": "assistant", "content": "b"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == [
            {"type": "text", "text": "a"},
            {"type": "text", "text": "b"},
        ]

        # Trailing assistant carrying tool_use blocks is not rerouted
        result = AnthropicProvider._merge_consecutive([
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "let me search"},
                    {"type": "tool_use", "id": "t1", "name": "search", "input": {}},
                ],
            }
        ])
        assert result == []

        # Leading bare assistant gets synthetic user opener
        result = AnthropicProvider._merge_consecutive([
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "ok"},
            {"role": "assistant", "content": "reply"},
        ])
        assert [m["role"] for m in result] == ["user", "assistant", "user"]
        assert result[0]["content"] == "(conversation continued)"
        assert result[1]["content"] == "hi"
        assert result[2]["content"] == "ok"

        # Leading assistant with tool_use left alone so paired tool_result stays intact
        result = AnthropicProvider._merge_consecutive([
            {
                "role": "assistant",
                "content": [
                    {"type": "tool_use", "id": "t1", "name": "search", "input": {}},
                ],
            },
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": "ok"},
                ],
            },
        ])
        assert [m["role"] for m in result] == ["assistant", "user"]
