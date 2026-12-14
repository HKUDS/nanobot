from nanobot.channels.signal.runtime import _markdown_to_signal, _partition_styles
from nanobot.utils.helpers import split_message


def _utf16_len(s: str) -> int:
    return len(s.encode("utf-16-le")) // 2


def styles_for(plain: str, text_styles: list[str]) -> dict[str, list[str]]:
    """Return a dict mapping each styled substring to its style list."""
    result: dict[str, list[str]] = {}
    for entry in text_styles:
        start_s, length_s, style = entry.split(":", 2)
        start, length = int(start_s), int(length_s)
        span = plain[start : start + length]
        result.setdefault(span, []).append(style)
    return result


def utf16_styles_for(plain: str, text_styles: list[str]) -> dict[str, list[str]]:
    """Like styles_for, but slices `plain` using UTF-16 offsets (Signal's units)."""
    encoded = plain.encode("utf-16-le")
    result: dict[str, list[str]] = {}
    for entry in text_styles:
        start_s, length_s, style = entry.split(":", 2)
        start, length = int(start_s), int(length_s)
        span = encoded[start * 2 : (start + length) * 2].decode("utf-16-le")
        result.setdefault(span, []).append(style)
    return result


# Non-BMP / UTF-16 offsets
# Signal's BodyRange (and signal-cli's textStyle) interprets start/length in
# UTF-16 code units. Python's len() counts code points, so characters outside
# the BMP (emojis, supplementary CJK) shift offsets by +1 per occurrence.


def assert_within_utf16_bounds(plain: str, styles: list[str]) -> None:
    limit = _utf16_len(plain)
    for entry in styles:
        start_s, length_s, _ = entry.split(":", 2)
        start, length = int(start_s), int(length_s)
        assert start >= 0
        assert start + length <= limit, f"range {entry} exceeds utf-16 length {limit} of {plain!r}"


def test_plain_markdown_links_quotes_and_lists():
    unstyled_cases = [
        ("empty", "", ""),
        ("plain_text", "hello world", "hello world"),
        ("blockquote_strips_marker", "> some quote", "some quote"),
        ("link_text_differs_from_url", "[Click here](https://example.com)", "Click here (https://example.com)"),
        ("link_text_equals_url", "[https://example.com](https://example.com)", "https://example.com"),
        ("unclosed_bold_falls_through_as_plain", "**bold", "**bold"),
        ("unclosed_inline_code_falls_through_as_plain", "use `grep", "use `grep"),
    ]
    for case_id, markdown, expected_plain in unstyled_cases:
        plain, styles = _markdown_to_signal(markdown)
        assert plain == expected_plain, f"case={case_id}"
        assert styles == [], f"case={case_id}"

    plain, _ = _markdown_to_signal("[example.com](https://example.com)")
    assert plain == "https://example.com"

    plain, _ = _markdown_to_signal("- item one")
    assert plain == "• item one"

    plain, _ = _markdown_to_signal("* item two")
    assert plain == "• item two"

    plain, _ = _markdown_to_signal("1. first\n2. second")
    assert "1. first" in plain
    assert "2. second" in plain


def test_markdown_style_mapping_format_and_ascii_bounds():
    style_cases = [
        ("bold_stars", "say **hello** now", "say hello now", "hello", "BOLD"),
        ("bold_underscores", "say __hello__ now", "say hello now", "hello", "BOLD"),
        ("italic_star", "say *hello* now", "say hello now", "hello", "ITALIC"),
        ("italic_underscore", "say _hello_ now", "say hello now", "hello", "ITALIC"),
        ("strikethrough", "say ~~hello~~ now", "say hello now", "hello", "STRIKETHROUGH"),
        ("inline_code", "run `ls -la` here", "run ls -la here", "ls -la", "MONOSPACE"),
        ("header_becomes_bold", "# My Title", "My Title", "My Title", "BOLD"),
        ("h2_becomes_bold", "## Sub-section", "Sub-section", "Sub-section", "BOLD"),
    ]
    for case_id, markdown, expected_plain, styled_text, style in style_cases:
        plain, styles = _markdown_to_signal(markdown)
        assert plain == expected_plain, f"case={case_id}"
        assert styles_for(plain, styles) == {styled_text: [style]}, f"case={case_id}"

    # Style range wire format
    _, styles = _markdown_to_signal("**bold** text")
    for entry in styles:
        parts = entry.split(":")
        assert len(parts) == 3
        assert parts[0].isdigit()
        assert parts[1].isdigit()
        assert parts[2] in {"BOLD", "ITALIC", "STRIKETHROUGH", "MONOSPACE", "SPOILER"}

    # Style ranges stay within bounds
    plain, styles = _markdown_to_signal("hello **world** end")
    for entry in styles:
        start_s, length_s, _ = entry.split(":", 2)
        start, length = int(start_s), int(length_s)
        assert start >= 0
        assert start + length <= len(plain)

    # ASCII offsets exact
    plain, styles = _markdown_to_signal("**bold** plain *it*")
    assert plain == "bold plain it"
    assert sorted(styles) == sorted(["0:4:BOLD", "11:2:ITALIC"])


def test_code_blocks_inline_code_and_tables():
    # Plain fenced code block
    plain, styles = _markdown_to_signal("```\nprint('hi')\n```")
    assert plain.rstrip("\n") == "print('hi')"
    assert {
        span.rstrip("\n"): span_styles
        for span, span_styles in utf16_styles_for(plain, styles).items()
    } == {"print('hi')": ["MONOSPACE"]}
    assert_within_utf16_bounds(plain, styles)

    # Code block with language tag
    plain, styles = _markdown_to_signal("```python\ncode\n```")
    assert "code" in plain
    assert any("MONOSPACE" in s for s in styles)

    # Code block content is not processed for nested markdown
    plain, styles = _markdown_to_signal("```\n**not bold**\n```")
    assert "**not bold**" in plain
    for entry in styles:
        assert "BOLD" not in entry

    # Inline code content is not processed for nested markdown
    plain, styles = _markdown_to_signal("use `**raw**` please")
    assert "**raw**" in plain
    for entry in styles:
        assert "BOLD" not in entry

    # Markdown table rendered as monospace
    plain, styles = _markdown_to_signal("| A | B |\n| - | - |\n| 1 | 2 |")
    assert "A" in plain and "B" in plain
    assert any("MONOSPACE" in s for s in styles)


def test_combined_inline_styles_and_blockquotes():
    # Adjacent bold and italic with separator
    plain, styles = _markdown_to_signal("**bold** and *italic*")
    assert plain == "bold and italic"
    sd = styles_for(plain, styles)
    assert sd.get("bold") == ["BOLD"]
    assert sd.get("italic") == ["ITALIC"]

    # Adjacent bold and italic without separator
    plain, styles = _markdown_to_signal("**bold***italic*")
    assert plain == "bolditalic"
    sd = styles_for(plain, styles)
    assert sd.get("bold") == ["BOLD"]
    assert sd.get("italic") == ["ITALIC"]

    # Nested outer bold + inner italic
    plain, styles = _markdown_to_signal("**_combo_**")
    assert plain == "combo"
    sd = styles_for(plain, styles)
    assert set(sd.get("combo", [])) == {"BOLD", "ITALIC"}

    # Inline code inside blockquote
    plain, styles = _markdown_to_signal("> use `grep`")
    assert plain == "use grep"
    sd = styles_for(plain, styles)
    assert sd.get("grep") == ["MONOSPACE"]

    # Multiline mixed formatting
    md = "**Title**\n\nSome *italic* text.\n\n- bullet\n- another"
    plain, styles = _markdown_to_signal(md)
    assert "Title" in plain
    assert "italic" in plain
    assert "• bullet" in plain
    sd = styles_for(plain, styles)
    assert "BOLD" in sd.get("Title", [])
    assert "ITALIC" in sd.get("italic", [])


def test_headers_with_nested_inline_code_and_bold():
    # Header with inline code splits bold and monospace spans
    plain, styles = _markdown_to_signal("# Use `grep`")
    assert plain == "Use grep"
    assert utf16_styles_for(plain, styles) == {
        "Use ": ["BOLD"], "grep": ["MONOSPACE"],
    }
    assert_within_utf16_bounds(plain, styles)

    # Header with inner bold covers whole header
    plain, styles = _markdown_to_signal("# **wrap** me")
    assert plain == "wrap me"
    assert_within_utf16_bounds(plain, styles)
    assert all(s.endswith(":BOLD") for s in styles)
    bold_ranges = [s for s in styles if s.endswith(":BOLD")]
    covered = set()
    for entry in bold_ranges:
        start, length, _ = entry.split(":", 2)
        for i in range(int(start), int(start) + int(length)):
            covered.add(i)
    assert covered == set(range(_utf16_len(plain)))


def test_style_offsets_use_utf16():
    cases = [
        ("bold_with_emoji_inside", "**hi 🎉 bye**", "hi 🎉 bye", "hi 🎉 bye", "BOLD"),
        ("italic_with_trailing_emoji", "*bye 🎉*", "bye 🎉", "bye 🎉", "ITALIC"),
        ("bold_after_emoji_prefix", "🎉 **bold**", "🎉 bold", "bold", "BOLD"),
        ("bold_after_and_inside_emoji", "🎉 **a 🎊 b**", "🎉 a 🎊 b", "a 🎊 b", "BOLD"),
        ("supplementary_cjk_in_bold", "**𠮷野家**", "𠮷野家", "𠮷野家", "BOLD"),
        ("zwj_emoji_in_bold", "**hi 👨‍👩‍👧 bye**", "hi 👨‍👩‍👧 bye", "hi 👨‍👩‍👧 bye", "BOLD"),
    ]
    for case_id, markdown, expected_plain, styled_text, style in cases:
        plain, styles = _markdown_to_signal(markdown)
        assert plain == expected_plain, f"case={case_id}"
        assert utf16_styles_for(plain, styles) == {styled_text: [style]}, f"case={case_id}"
        assert_within_utf16_bounds(plain, styles)


def test_reported_daily_brief_pattern():
    """Regression for the reported bug: a single non-BMP emoji shifts every
    subsequent styled span left by 1 UTF-16 unit, lopping off the last letter.
    """
    md = (
        "**Weather**\n"
        "- Conditions: 🌩️ Thunderstorms\n\n"
        "**News**\n"
        "*World*\n"
        "*Local*\n\n"
        "**Quote of the Day**"
    )
    plain, styles = _markdown_to_signal(md)
    sd = utf16_styles_for(plain, styles)
    assert sd.get("Weather") == ["BOLD"]
    assert sd.get("News") == ["BOLD"]
    assert sd.get("World") == ["ITALIC"]
    assert sd.get("Local") == ["ITALIC"]
    assert sd.get("Quote of the Day") == ["BOLD"]
    assert_within_utf16_bounds(plain, styles)


# Chunk redistribution
# split_message can break a long Signal payload into multiple chunks. The
# style ranges from _markdown_to_signal are anchored to the full text, so
# they must be redistributed per-chunk with rebased offsets — otherwise
# styles for chunks 1..N are silently lost.


def test_partition_styles_basic_boundaries_and_whitespace():
    # Single chunk passthrough
    plain, styles = _markdown_to_signal("**bold** plain *it*")
    assert _partition_styles(plain, [plain], styles) == [styles]

    # Empty styles
    assert _partition_styles("hello world", ["hello world"], []) == [[]]
    assert _partition_styles("hello world", ["hello", "world"], []) == [[], []]

    # Drops styles falling only in stripped whitespace outside chunks
    assert _partition_styles("a   b", ["a", "b"], ["1:3:BOLD"]) == [[], []]

    # Keeps offset in indented chunk after LF and CRLF boundaries
    plain_lf = "header\n    code"
    chunks_lf = split_message(plain_lf, 10)
    assert chunks_lf == ["header", "    code"]
    assert _partition_styles(plain_lf, chunks_lf, ["11:4:BOLD"]) == [[], ["4:4:BOLD"]]

    plain_crlf = "header\r\n    code"
    chunks_crlf = split_message(plain_crlf, 10)
    assert chunks_crlf == ["header", "    code"]
    assert _partition_styles(plain_crlf, chunks_crlf, ["12:4:BOLD"]) == [[], ["4:4:BOLD"]]

    # Style range spanning multiple chunks is split across them
    plain_span = "abc def"
    chunks_span = split_message(plain_span, 4)
    assert chunks_span == ["abc", "def"]
    parts_span = _partition_styles(plain_span, chunks_span, ["0:7:BOLD"])
    assert parts_span[0] == ["0:3:BOLD"]
    assert parts_span[1] == ["0:3:BOLD"]


def test_partition_styles_multichunk_rebasing_and_non_bmp():
    # Long message preserves styles rebased into later chunks
    line_a = "alpha " * 5
    line_b = "beta " * 5
    md = f"{line_a.strip()}\n\n{line_b.strip()}\n\n**tail**"
    plain, styles = _markdown_to_signal(md)
    chunks = split_message(plain, len(line_a.strip()) + 2)
    assert len(chunks) >= 2, "test setup must produce a split"
    parts = _partition_styles(plain, chunks, styles)
    final_chunk = chunks[-1]
    final_styles = parts[-1]
    assert any("BOLD" in s for s in final_styles)
    for entry in final_styles:
        s, ln, _ = entry.split(":", 2)
        start, length = int(s), int(ln)
        slice_ = final_chunk.encode("utf-16-le")[start * 2 : (start + length) * 2].decode(
            "utf-16-le"
        )
        assert slice_ == "tail"

    # Chunk zero styles stay unchanged at offset 0
    plain_head, styles_head = _markdown_to_signal("**head** middle and **tail**")
    chunks_head = split_message(plain_head, 12)
    assert len(chunks_head) >= 2
    parts_head = _partition_styles(plain_head, chunks_head, styles_head)
    head_entries = [s for s in parts_head[0] if "BOLD" in s]
    assert any(s.startswith("0:4:") for s in head_entries)

    # Non-BMP emoji in earlier chunk shifts UTF-16 rebasing accurately for later chunk
    plain_emoji, styles_emoji = _markdown_to_signal("🎉 alpha beta gamma\n\n**tail**")
    chunks_emoji = split_message(plain_emoji, 18)
    assert len(chunks_emoji) >= 2
    parts_emoji = _partition_styles(plain_emoji, chunks_emoji, styles_emoji)
    final_styles = parts_emoji[-1]
    assert any("BOLD" in s for s in final_styles)
    final_chunk = chunks_emoji[-1]
    for entry in final_styles:
        s, ln, _ = entry.split(":", 2)
        start, length = int(s), int(ln)
        slice_ = final_chunk.encode("utf-16-le")[start * 2 : (start + length) * 2].decode(
            "utf-16-le"
        )
        assert slice_ == "tail"
