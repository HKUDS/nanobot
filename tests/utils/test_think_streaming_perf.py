from __future__ import annotations

import asyncio
import re

import pytest

from nanobot.utils import helpers
from nanobot.utils.helpers import (
    IncrementalThinkExtractor,
    extract_think,
    strip_reasoning_tags,
    strip_think,
)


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
