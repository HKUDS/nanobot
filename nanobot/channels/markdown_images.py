"""Edit only Markdown image spans, leaving the rest of the transcript literal."""

from bisect import bisect_right
from collections.abc import Callable
from io import StringIO
from itertools import accumulate
from pathlib import Path
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt
from markdown_it.helpers import parseLinkDestination
from markdown_it.rules_inline import StateInline, image
from markdown_it.token import Token

from nanobot.security.workspace_policy import resolve_allowed_path

IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"})
VIDEO_EXTENSIONS = frozenset({".mp4", ".mov", ".webm"})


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
    replace_image: Callable[[str, str], str | None] | None = None,
) -> str:
    """Rewrite destinations, replace inline images, or keep just their labels for search."""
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
        if (block.type == "definition" and resolve_url is None and replace_image is None
                and block.meta["id"] in env["image_refs"]):
            parts.append(text[cursor:lines[first]])
            cursor = lines[last]
            continue
        images = [token for token in block.children or () if token.type == "image"]
        if not images:
            continue
        position = _source_position(block.content, first, source, lines)
        for token in images:
            start, end = token.meta["span"]
            if replace_image is not None:
                if "label" in token.meta:
                    continue
                replacement = replace_image(str(token.attrGet("src")), _image_label(token))
                if replacement is None:
                    continue
            elif resolve_url is None:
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


def local_media_path(
    url: str, workspace: Path, media_dir: Path | None, *,
    video: bool = False, local_path_schemes: tuple[str, ...] = (),
) -> Path | None:
    """Resolve allowed local media. Opted-in URI schemes may wrap an absolute path."""
    try:
        scheme, separator, target = url.partition(":")
        if separator and scheme.lower() in local_path_schemes:
            if target.startswith("//") or not Path(target).is_absolute():
                return None
            url = target
        if not url or url.startswith(("/api/media/", "#")):
            return None
        parsed = urlsplit(url)
        if parsed.netloc or parsed.query or parsed.fragment:
            return None
        # urlsplit treats a Windows drive letter as a scheme. Keep the drive,
        # but reject URLs, drive-relative paths and network shares.
        path = Path(unquote(url))
        if (parsed.scheme or path.drive) and not (len(path.drive) == 2 and path.is_absolute()):
            return None
        extensions = IMAGE_EXTENSIONS | VIDEO_EXTENSIONS if video else IMAGE_EXTENSIONS
        if path.suffix.lower() not in extensions:
            return None
        resolved = resolve_allowed_path(
            path, workspace=workspace, allowed_root=workspace,
            extra_allowed_roots=[media_dir] if media_dir else None,
        )
        if resolved.suffix.lower() in extensions and resolved.is_file():
            return resolved
    except (ValueError, OSError, RuntimeError):
        pass
    return None


def extract_reply_images(text: str, workspace: Path, media_dir: Path) -> tuple[str, list[str]]:
    """Convert local Markdown images to ordered attachments without touching links or code."""
    paths: dict[str, None] = {}

    def extract(url: str, label: str) -> str | None:
        if url.startswith(("http://", "https://", "//", "/api/media/")):
            return None
        path = local_media_path(url, workspace, media_dir)
        if path is None:
            return label
        paths[str(path)] = None
        return ""

    return project_markdown_images(text, replace_image=extract).rstrip(), list(paths)
