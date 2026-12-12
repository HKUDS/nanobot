"""Edit only Markdown image spans, leaving the rest of the transcript literal."""

from bisect import bisect_right
from collections.abc import Callable
from io import StringIO
from itertools import accumulate

from markdown_it import MarkdownIt
from markdown_it.helpers import parseLinkDestination
from markdown_it.rules_inline import StateInline, image
from markdown_it.token import Token


def _image_with_span(state: StateInline, silent: bool) -> bool:
    # Inline tokens have no source map. Record the range consumed by the built-in rule.
    start = state.pos
    if not image(state, silent):
        return False
    if not silent:
        token = state.tokens[-1]
        token.meta["span"] = start, state.pos
        if label := token.meta.get("label"):
            state.env["image_refs"].add(label)
    return True


_MD = MarkdownIt("commonmark", {"store_labels": True, "inline_definitions": True})
_MD.inline.ruler.at("image", _image_with_span)


def _image_label(image_token: Token) -> str:
    # Keep code and escaped text, but never copy link destinations from token attributes.
    return ''.join(
        _image_label(child) if child.type == 'image' else
        '\n' if child.type in ('softbreak', 'hardbreak') else child.content
        for child in image_token.children or ()
    )


def _source_position(
    content: str, first_line: int, source: str, lines: list[int],
) -> Callable[[int], int]:
    # Inline offsets exclude list/quote prefixes, indentation and CR in CRLF.
    starts: list[int] = []
    shifts: list[int] = []
    offset = 0
    row = first_line
    for line in content.split("\n"):
        body = line.lstrip(" \t")  # partial tabs may have become spaces
        start = source.index(body, lines[row])
        starts.append(offset)
        shifts.append(start - (len(line) - len(body)) - offset)
        offset += len(line) + 1
        row = bisect_right(lines, start)
    return lambda pos: pos + shifts[bisect_right(starts, pos) - 1]


def project_markdown_images(
    text: str, *, resolve_url: Callable[[str], str | None] | None = None,
) -> str:
    """Keep alt text for search, or rewrite inline destinations only for media replay."""
    if "![" not in text:
        return text
    env = {"image_refs": set[str]()}
    blocks = _MD.parse(text, env)
    # Match CommonMark line boundaries (CR, LF, CRLF) and NUL normalization.
    source = text.replace("\0", "\ufffd")
    lines = list(accumulate(map(len, StringIO(source, newline="")), initial=0))
    parts: list[str] = []
    cursor = 0
    for block in blocks:
        if not block.map:
            continue
        first, last = block.map
        if block.type == "definition" and resolve_url is None and block.meta["id"] in env["image_refs"]:
            parts.append(text[cursor:lines[first]])
            cursor = lines[last]
            continue
        images = [token for token in block.children or () if token.type == "image"]
        if not images:
            continue
        position = _source_position(block.content, first, source, lines)
        for token in images:
            start, end = token.meta["span"]
            if resolve_url is None:
                replacement = _image_label(token)
            else:
                if "label" in token.meta:  # Reference definitions may also serve ordinary links.
                    continue
                start += len("![](") + len(token.content)
                while block.content[start] in " \t\n":
                    start += 1
                dest = parseLinkDestination(block.content, start, end)
                if not dest.ok or not (replacement := resolve_url(dest.str)):
                    continue
                end = dest.pos
            parts.append(text[cursor:position(start)])
            parts.append(replacement)
            cursor = position(end)
    parts.append(text[cursor:])
    return "".join(parts)
