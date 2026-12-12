from nanobot.providers.base import SYNTHETIC_USER_CONTENT, LLMProvider


class TestEnforceRoleAlternation:

    def test_basic_sequences_and_immutability(self):
        assert LLMProvider._enforce_role_alternation([]) == []

        already_alternating = [
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello!"},
            {"role": "user", "content": "Bye"},
        ]
        result = LLMProvider._enforce_role_alternation(already_alternating)
        assert len(result) == 4
        assert result[-1]["role"] == "user"

        only_assistants = [
            {"role": "assistant", "content": "A"},
            {"role": "assistant", "content": "B"},
        ]
        assert LLMProvider._enforce_role_alternation(only_assistants) == []

        # Original messages must not be mutated when merging consecutive user turns.
        immutable_input = [
            {"role": "user", "content": "Hello"},
            {"role": "user", "content": "World"},
        ]
        original_first = dict(immutable_input[0])
        LLMProvider._enforce_role_alternation(immutable_input)
        assert immutable_input[0] == original_first
        assert len(immutable_input) == 2

        realistic = [
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "What is 2+2?"},
            {"role": "assistant", "content": "4"},
            {"role": "user", "content": "And 3+3?"},
            {"role": "user", "content": "(please be quick)"},
            {"role": "assistant", "content": "6"},
        ]
        result = LLMProvider._enforce_role_alternation(realistic)
        assert len(result) == 4
        assert result[2]["role"] == "assistant"
        assert result[3]["role"] == "user"
        assert "And 3+3?" in result[3]["content"]
        assert "(please be quick)" in result[3]["content"]

    def test_merges_consecutive_user_and_assistant_without_merging_system_or_tool(self):
        user_result = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "    return x"},
            {"role": "user", "content": "Summarize this.\n"},
        ])
        assert user_result == [{"role": "user", "content": "    return x\n\nSummarize this.\n"}]

        assistant_result = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": ""},
            {"role": "assistant", "content": "Hello!"},
            {"role": "assistant", "content": "How can I help?"},
            {"role": "assistant", "content": ""},
            {"role": "user", "content": "Thanks"},
        ])
        assert len(assistant_result) == 3
        assert assistant_result[1]["content"] == "Hello!\n\nHow can I help?"

        system_result = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "System A"},
            {"role": "system", "content": "System B"},
            {"role": "user", "content": "Hi"},
        ])
        assert len(system_result) == 3
        assert system_result[0]["content"] == "System A"
        assert system_result[1]["content"] == "System B"

        tool_result = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
            {"role": "tool", "content": "result1", "tool_call_id": "1"},
            {"role": "tool", "content": "result2", "tool_call_id": "2"},
            {"role": "user", "content": "Next"},
        ])
        tool_msgs = [m for m in tool_result if m["role"] == "tool"]
        assert len(tool_msgs) == 2

    def test_consecutive_user_messages_preserve_multimodal_order(self):
        image = {
            "type": "image_url",
            "image_url": {"url": "data:image/png;base64,aW1hZ2U="},
        }

        text_before_image = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Earlier unanswered question"},
            {
                "role": "user",
                "content": [image, {"type": "text", "text": "The error is here"}],
            },
        ])
        assert text_before_image == [{
            "role": "user",
            "content": [
                {"type": "text", "text": "Earlier unanswered question"},
                image,
                {"type": "text", "text": "The error is here"},
            ],
        }]

        image_before_text = LLMProvider._enforce_role_alternation([
            {
                "role": "user",
                "content": [image, {"type": "text", "text": "First question"}],
            },
            {"role": "user", "content": "Follow-up detail"},
        ])
        assert image_before_text == [{
            "role": "user",
            "content": [
                image,
                {"type": "text", "text": "First question"},
                {"type": "text", "text": "Follow-up detail"},
            ],
        }]

    def test_consecutive_assistant_preserves_tool_call_messages(self):
        cases = [
            (
                "keeps_later_tool_call_message",
                [
                    {"role": "user", "content": "Hi"},
                    {"role": "assistant", "content": "Previous reply"},
                    {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
                    {"role": "tool", "content": "result1", "tool_call_id": "1"},
                    {"role": "user", "content": "Next"},
                ],
            ),
            (
                "does_not_overwrite_existing_tool_call_message",
                [
                    {"role": "user", "content": "Hi"},
                    {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
                    {"role": "assistant", "content": "Later plain assistant"},
                    {"role": "tool", "content": "result1", "tool_call_id": "1"},
                    {"role": "user", "content": "Next"},
                ],
            ),
        ]
        for label, msgs in cases:
            result = LLMProvider._enforce_role_alternation(msgs)
            assert result[1]["role"] == "assistant", label
            assert result[1]["tool_calls"] == [{"id": "1"}], label
            assert result[1]["content"] is None, label
            assert result[2]["role"] == "tool", label

    def test_trailing_assistant_removal_and_recovery(self):
        # Multiple trailing assistants after a user message are stripped.
        multiple_trailing = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "A"},
            {"role": "assistant", "content": "B"},
        ])
        assert len(multiple_trailing) == 1
        assert multiple_trailing[0]["role"] == "user"

        # A trailing assistant after only [system] is recovered as a user message
        # so providers do not receive a system-only prompt.
        recovered = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "You are helpful."},
            {"role": "assistant", "content": "Subagent completed successfully."},
        ])
        assert len(recovered) == 2
        assert recovered[0]["role"] == "system"
        assert recovered[1]["role"] == "user"
        assert "Subagent completed successfully." in recovered[1]["content"]

        # When a user message is already present, trailing assistant is dropped.
        with_user = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello!"},
        ])
        assert len(with_user) == 2
        assert with_user[-1]["role"] == "user"

        # When [system, tool, assistant] remains, recovery is not needed because
        # tool messages are valid non-system content.
        with_tool = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "You are helpful."},
            {"role": "tool", "content": "result", "tool_call_id": "1"},
            {"role": "assistant", "content": "Done."},
        ])
        assert len(with_tool) == 2
        assert with_tool[-1]["role"] == "tool"

    def test_leading_non_system_message_handling(self):
        # Leading plain assistant after system inserts a synthetic user message (GLM error 1214).
        patched = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "sys"},
            {"role": "assistant", "content": "previous reply"},
            {"role": "tool", "tool_call_id": "tc_1", "content": "result"},
            {"role": "assistant", "content": "after tool"},
        ])
        non_system = [m for m in patched if m["role"] != "system"]
        assert non_system[0]["role"] == "user"
        assert non_system[0]["content"] == SYNTHETIC_USER_CONTENT
        assert non_system[1]["role"] == "assistant"

        # Leading assistant with tool_calls is left as-is because tool results follow.
        tool_call_leading = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "sys"},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "tc_1", "type": "function", "function": {"name": "ls", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "tc_1", "content": "result"},
        ])
        non_system = [m for m in tool_call_leading if m["role"] != "system"]
        assert non_system[0]["role"] == "assistant"
        assert non_system[0].get("tool_calls") is not None

        # Leading user message after system is not patched.
        user_leading = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ])
        assert user_leading[1]["role"] == "user"
        assert user_leading[1]["content"] == "hello"
