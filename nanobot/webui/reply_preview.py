"""Plain text for a completion notification, derived only from the delivered reply."""

from markdown_it import MarkdownIt

from nanobot.utils.helpers import strip_think

_MARKDOWN = MarkdownIt("commonmark")
_MAX_SOURCE = 4096
_MAX_PREVIEW = 120


def reply_preview(reply: str | None) -> str | None:
    if not reply:
        return None
    source = strip_think(reply[:_MAX_SOURCE])
    lines: list[str] = []
    for block in _MARKDOWN.parse(source):
        if block.type == "inline":
            lines.append("".join(
                child.content if child.type in {"text", "code_inline"} else "\n"
                for child in block.children or ()
                if child.type in {"text", "code_inline", "softbreak", "hardbreak"}
            ))
        elif block.type in {"fence", "code_block"}:
            lines.append(block.content)
    visible = [line.strip() for line in "\n".join(lines).splitlines() if line.strip()]
    if not visible:
        return None
    text = " ".join(" ".join(visible[:2]).split())
    # A link cut off at the source limit parses as literal text, URL and all.
    if len(reply) > _MAX_SOURCE and "](" in text[:_MAX_PREVIEW]:
        return None
    if len(text) > _MAX_PREVIEW or len(visible) > 2 or len(reply) > _MAX_SOURCE:
        return text[:_MAX_PREVIEW - 1].rstrip() + "…"
    return text
