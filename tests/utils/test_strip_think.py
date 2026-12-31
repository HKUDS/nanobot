import asyncio
import re

import pytest

from nanobot.utils import helpers
from nanobot.utils.helpers import (
    IncrementalThinkExtractor,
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


def test_think_regex_constants_are_precompiled() -> None:
    for name in (
        "_CLOSED_THINK_RE",
        "_UNCLOSED_LEADING_THINK_RE",
        "_LEADING_SELF_CLOSING_THINKING_RE",
        "_INLINE_SELF_CLOSING_THINKING_RE",
        "_MALFORMED_THINK_OPEN_RE",
        "_LEADING_THINK_CLOSE_RE",
        "_THINK_CLOSE_RE",
        "_LEADING_CHANNEL_RE",
        "_TRAILING_PARTIAL_CONTROL_TAG_RE",
        "_STANDALONE_ANGLE_RE",
        "_LEADING_REASONING_SELF_CLOSING_RE",
        "_REASONING_SELF_CLOSING_RE",
        "_LEADING_REASONING_OPEN_RE",
        "_TRAILING_PARTIAL_THINKING_RE",
    ):
        assert isinstance(getattr(helpers, name), re.Pattern), name


def test_strip_think_code_with_angle_brackets_and_edge_cases() -> None:
    long_code = "def f(x):\n    if x[0] < 10:\n        return True\n" + ("    pass\n" * 4000)
    assert strip_think(long_code) == long_code.strip()

    for partial in (
        "<t",
        "<th",
        "<thi",
        "<thin",
        "<think",
        "<think>",
        "</t",
        "</th",
        "</think",
        "<thought",
        "<c",
        "<ch",
        "<channel",
        "<channel|",
        "<|c",
        "<|chan",
        "<|channel",
        "<|channel|>",
    ):
        assert strip_think(f"{long_code}{partial}") == long_code.strip(), repr(partial)

    cases = [
        ("<", ""),
        ("  <", ""),
        ("<|", ""),
        ("  <|\n", ""),
        ("  <|   ", "<|"),
        ("  <|\n\n", "<|"),
        ("a <", "a <"),
        ("a <|", "a <|"),
        ("answer <thi\n", "answer"),
        ("answer <thi\n\n", "answer <thi"),
        ("answer <thi ", "answer <thi"),
        ("   <|<thi", ""),
        ("   <|<thi\n", ""),
        ("   <|   <thi", "<|"),
        ("<thinking/>hello", "hello"),
        ("hello" + (" " * 50) + "<thinking/>" + (" " * 50), "hello"),
        ("hello <thi" + (" " * 50) + "</thinking>" + (" " * 50), "hello"),
        ("<think/>ok", "<think/>ok"),
        ("<thought/>ok", "<thought/>ok"),
        ("<think>unclosed\nline2\n", ""),
        ("  <thought>unclosed...", ""),
        ("prefix <think>literal mention", "prefix <think>literal mention"),
        ("<think</think>answer", "answer"),
        ("</think><|channel|>answer", "answer"),
        ("<channel|>answer", "answer"),
        ("<think广场", "广场"),
        ("<thinker>keep</thinker>", "<thinker>keep</thinker>"),
        ("hello <t<th", "hello <t"),
        ("hello <t<", "hello <t<"),
    ]
    for raw, expected in cases:
        assert strip_think(raw) == expected, repr(raw)


def test_strip_reasoning_tags_edge_cases_and_long_buffers() -> None:
    long_reasoning = "Check bound: if x[0] < 10:\n" + ("step detail\n" * 4000)
    assert strip_reasoning_tags(long_reasoning) == long_reasoning.strip()
    assert strip_reasoning_tags(f"  <thinking>\n{long_reasoning}\n</thinking>  ") == long_reasoning.strip()
    assert strip_reasoning_tags(f"{long_reasoning}   <thi") == long_reasoning.strip()
    assert strip_reasoning_tags(f"{long_reasoning}   </th\n") == long_reasoning.strip()

    cases = [
        ("<think/>step", "step"),
        ("<thinking/>step", "step"),
        ("<thought/>step", "step"),
        ("step" + (" " * 50) + "<thought/>" + (" " * 50), "step"),
        ("step" + (" " * 50) + "</thinking>" + (" " * 50), "step"),
        ("step <thi" + (" " * 50) + "</thinking>   ", "step"),
        ("<thinking><thinking/>", ""),
        ("<think/><thinking>body</thinking>", "body"),
        ("body   <thi\n", "body"),
        ("body   <thi\n\n", "body   <thi"),
        ("body   <thi ", "body   <thi"),
        ("body   <thi\r\n", "body   <thi"),
        ("body <t<th", "body <t"),
        ("body <", "body <"),
    ]
    for raw, expected in cases:
        assert strip_reasoning_tags(raw) == expected, repr(raw)

    assert strip_reasoning_tags(None) == ""
    assert strip_reasoning_tags(123) == ""
    assert strip_reasoning_tags(object()) == ""


def test_incremental_think_extractor_skips_strip_think_and_streams_blocks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(*_args: object, **_kwargs: object) -> object:
        raise AssertionError("IncrementalThinkExtractor.feed must not call strip_think/extract_think")

    monkeypatch.setattr(helpers, "strip_think", fail)
    monkeypatch.setattr(helpers, "extract_think", fail)

    async def run() -> None:
        extractor = IncrementalThinkExtractor()
        emitted: list[str] = []

        async def emit(chunk: str) -> None:
            emitted.append(chunk)

        assert await extractor.feed("if x[0] < 10:\n    pass", emit) is False
        assert await extractor.feed("<think>step 1 still open", emit) is False
        assert await extractor.feed("<think>step 1</think>", emit) is True
        assert emitted == ["step 1"]

        assert await extractor.feed("<think>step 1</think>\nif x[0] < 10:", emit) is False
        assert (
            await extractor.feed(
                "<think>step 1</think>\nanswer\n<thought>step 2</thought>",
                emit,
            )
            is True
        )
        assert emitted == ["step 1", "\n\nstep 2"]

        extractor.reset()
        assert await extractor.feed("<think>   </think>", emit) is False
        assert await extractor.feed("<thinking>fresh</thinking>", emit) is True
        assert emitted == ["step 1", "\n\nstep 2", "fresh"]

    asyncio.run(run())


def test_extract_think_preserves_empty_closed_and_unclosed_semantics() -> None:
    assert extract_think("Hello <think></think> World") == ("", "Hello  World")
    assert extract_think("<think>unclosed") == (None, "")
    assert extract_think("if x[0] < 10: pass") == (None, "if x[0] < 10: pass")
    assert extract_think("<think>a</think>x<thought>b</thought>y") == ("a\n\nb", "xy")
