from nanobot.providers.anthropic_provider import AnthropicProvider


class TestMergeConsecutive:

    def test_alternation_consecutive_and_trailing_assistant(self):
        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "bye"},
        ])
        assert len(result) == 3
        assert [m["role"] for m in result] == ["user", "assistant", "user"]

        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "a"},
            {"role": "user", "content": "b"},
            {"role": "assistant", "content": "reply"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"

        result = AnthropicProvider._merge_consecutive([
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "hello"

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

        assert AnthropicProvider._merge_consecutive([]) == []
        single = AnthropicProvider._merge_consecutive([{"role": "user", "content": "hi"}])
        assert len(single) == 1

    def test_assistant_only_and_leading_assistant_rules(self):
        result = AnthropicProvider._merge_consecutive([{"role": "assistant", "content": "hi"}])
        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "hi"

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

        result = AnthropicProvider._merge_consecutive([
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "ok"},
            {"role": "assistant", "content": "reply"},
        ])
        assert [m["role"] for m in result] == ["user", "assistant", "user"]
        assert result[0]["content"] == "(conversation continued)"
        assert result[1]["content"] == "hi"
        assert result[2]["content"] == "ok"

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
