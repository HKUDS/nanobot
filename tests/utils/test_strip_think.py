from nanobot.utils.helpers import (
    extract_reasoning,
    extract_think,
    strip_reasoning_tags,
    strip_think,
)


class TestStripThinkTag:

    def test_strip_think_tags_and_aliases(self):
        cases = [
            ("Hello <thought>reasoning</thought> World", "Hello  World"),
            ("<thought>ongoing...", ""),
            ("<thought>\nline1\nline2\n</thought>End", "End"),
            ("<thought>a < 3 and b > 2</thought>result", "result"),
            ("A<thought>x</thought>B<thought>y</thought>C", "ABC"),
            ("before<thought>  </thought>after", "beforeafter"),
            ("<thought/>some text", "<thought/>some text"),
            ("Hello <thinking>reasoning</thinking> World", "Hello  World"),
            ("<thinking>ongoing...", ""),
            ("<thinking/>some text", "some text"),
            ("Just normal text", "Just normal text"),
            ("", ""),
        ]
        for raw, expected in cases:
            assert strip_think(raw) == expected, repr(raw)


class TestStripThinkFalsePositive:
    """Ensure mid-content <think>/<thought> tags are NOT stripped (#3004)."""

    def test_mid_content_preserved_and_prefix_unclosed_stripped(self):
        preserved = [
            "*Think Stripping:* A new utility to strip `<think>` tags from output.",
            "The model emits <think> at the start of its response.",
            'Example:\n```\ntext = re.sub(r"<think>[\\s\\S]*", "", text)\n```\nDone.',
            "Gemma 4 uses `<thought>` blocks for reasoning.",
        ]
        for text in preserved:
            assert strip_think(text) == text, repr(text)

        assert strip_think("<think>reasoning without closing") == ""
        assert strip_think("  <think>reasoning...") == ""


class TestStripThinkMalformedLeaks:
    """Regression: Gemma 4's Ollama renderer occasionally emits a tag name
    with no closing '>', running straight into the user-facing content."""

    def test_malformed_leaks_orphans_and_channel_markers(self):
        cases = [
            ("<think广场照明灯目前绑定在'照明灯'策略下", "广场照明灯目前绑定在'照明灯'策略下"),
            ("<think The fountain opens at 09:00", "The fountain opens at 09:00"),
            ("<thought广场照明灯", "广场照明灯"),
            ("<thinker>content</thinker>", "<thinker>content</thinker>"),
            ("<think/>ok", "<think/>ok"),
            ("<thought/>ok", "<thought/>ok"),
            ("answer</think>", "answer"),
            ("</think>answer", "answer"),
            ("<channel|>喷泉策略：09:00 开启", "喷泉策略：09:00 开启"),
            ("<|channel|>answer", "answer"),
            ("喷泉策略说明 <thin", "喷泉策略说明"),
            ("answer <thought", "answer"),
            ("answer <think>", "answer"),
            ("喷泉策略说明 <|chan", "喷泉策略说明"),
            ("answer <channel", "answer"),
            ("answer <|channel|>", "answer"),
        ]
        for raw, expected in cases:
            assert strip_think(raw) == expected, repr(raw)


class TestStripThinkConservativePreserve:
    """Regression: malformed-tag / orphan cleanup must NOT touch legitimate prose/code."""

    def test_variants_and_literal_mentions_preserved(self):
        preserved = [
            "<think-foo>bar</think-foo>",
            "<think_foo>bar</think_foo>",
            "<think1>bar</think1>",
            "<think:foo>bar</think:foo>",
            "Use `</think>` to close a thinking block.",
            "The Harmony spec uses `<|channel|>` and `<channel|>` markers.",
            "Example:\n```\nif line.startswith('<channel|>'):\n    skip()\n```",
        ]
        for text in preserved:
            assert strip_think(text) == text, repr(text)


class TestExtractThink:

    def test_extract_think_variants_and_ollama_response(self):
        cases = [
            ("Hello World", None, "Hello World"),
            ("Hello <think>reasoning content\nhere</think> World", "reasoning content\nhere", "Hello  World"),
            ("Hello <thought>reasoning content</thought> World", "reasoning content", "Hello  World"),
            ("Hello <thinking>reasoning content</thinking> World", "reasoning content", "Hello  World"),
            ("A<think>first</think>B<thought>second</thought>C", "first\n\nsecond", "ABC"),
            ("<think>just thinking</think>", "just thinking", ""),
            ("<think>unclosed thinking...", None, ""),
            ("Hello <think></think> World", "", "Hello  World"),
            ("Hello <think>   \n World", None, "Hello <think>   \n World"),
            ("Start<think>first reasoning</think>middle<thought>second reasoning</thought>End",
             "first reasoning\n\nsecond reasoning", "StartmiddleEnd"),
        ]
        for text, expected_thinking, expected_clean in cases:
            thinking, clean = extract_think(text)
            assert thinking == expected_thinking, repr(text)
            assert clean == expected_clean, repr(text)

        ollama_text = """<think>
The user is asking about Python list comprehensions.
Let me explain the syntax and give examples.
</think>

List comprehensions in Python provide a concise way to create lists. Here's the syntax:

```python
[expression for item in iterable if condition]
```

For example:
```python
squares = [x**2 for x in range(10)]
```"""
        thinking, clean = extract_think(ollama_text)
        assert "list comprehensions" in thinking.lower()
        assert "Let me explain" in thinking
        assert "List comprehensions in Python" in clean
        assert "<think>" not in clean
        assert "</think>" not in clean


class TestExtractReasoning:

    def test_extract_reasoning_priority_and_fallbacks(self):
        cases = [
            ("<thinking>Preparing final response", None, "visible answer", "Preparing final response", "visible answer"),
            ("<thinking/>Preparing final response", None, "visible answer", "Preparing final response", "visible answer"),
            ("dedicated", None, "<think>inline</think>visible answer", "dedicated", "visible answer"),
            (
                None,
                [
                    {"type": "thinking", "thinking": "step 1"},
                    {"type": "thinking", "thinking": "step 2"},
                    {"type": "redacted_thinking"},
                ],
                "hello",
                "step 1\n\nstep 2",
                "hello",
            ),
            (None, None, "<think>plan</think>answer", "plan", "answer"),
            (None, None, "plain answer", None, "plain answer"),
            (None, [], "<think>plan</think>answer", "plan", "answer"),
        ]
        for rc, blocks, content, exp_reasoning, exp_content in cases:
            reasoning, clean = extract_reasoning(rc, blocks, content)
            assert reasoning == exp_reasoning, (rc, blocks, content)
            assert clean == exp_content, (rc, blocks, content)


class TestStripReasoningTags:

    def test_strip_reasoning_tags_wrappers_and_non_strings(self):
        assert strip_reasoning_tags("<thinking>Preparing final response") == "Preparing final response"
        assert strip_reasoning_tags("<thinking/>Preparing final response") == "Preparing final response"
        assert strip_reasoning_tags("Preparing final response</thinking>") == "Preparing final response"
        assert strip_reasoning_tags(object()) == ""
