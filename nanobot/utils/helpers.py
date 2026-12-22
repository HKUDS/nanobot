from __future__ import annotations

import base64
import json
import re
import shutil
import time
from contextlib import suppress
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING, Any, TypeVar, cast, overload

from loguru import logger

from nanobot.utils.atomic_file import atomic_write_lines as atomic_write_lines
from nanobot.utils.atomic_file import atomic_write_text as atomic_write_text
from nanobot.utils.file_io import ensure_dir as ensure_dir
from nanobot.utils.file_io import write_text_atomic as _write_text_atomic
from nanobot.utils.token_encoding import get_token_encoding as _get_token_encoding

if TYPE_CHECKING:
    from tiktoken import Encoding

    from nanobot.utils.token_encoding import PromptPrefix


_TOOLS_TOKEN_CACHE_MAX_ENTRIES = 64
_TOOLS_TOKEN_CACHE: dict[int, tuple[tuple[int, ...], dict[bool, int]]] = {}
_TOOLS_TOKEN_CACHE_LOCK = Lock()
_SURROGATE = re.compile(r"[\ud800-\udfff]")
_T = TypeVar("_T")


@overload
def sanitize_surrogates(text: str) -> str: ...


@overload
def sanitize_surrogates(text: _T) -> _T: ...


def sanitize_surrogates(text: Any) -> Any:
    if not isinstance(text, str) or text.isascii() or not _SURROGATE.search(text):
        return text
    return text.encode("utf-16-le", errors="surrogatepass").decode(
        "utf-16-le", errors="replace"
    )


def sanitize_surrogates_deep(value: Any) -> Any:
    if isinstance(value, str):
        return sanitize_surrogates(value)
    if isinstance(value, list):
        result_list: list[Any] = []
        mutated = False
        for item in cast(list[Any], value):
            new_item = sanitize_surrogates_deep(item)
            if new_item is not item:
                mutated = True
            result_list.append(new_item)
        return result_list if mutated else cast(Any, value)
    if isinstance(value, dict):
        result_dict: dict[Any, Any] = {}
        mutated = False
        for key, item in cast(dict[Any, Any], value).items():
            new_item = sanitize_surrogates_deep(item)
            if new_item is not item:
                mutated = True
            result_dict[key] = new_item
        return result_dict if mutated else cast(Any, value)
    if isinstance(value, tuple):
        tuple_value = cast(tuple[Any, ...], value)
        result_tuple = tuple(sanitize_surrogates_deep(item) for item in tuple_value)
        return (
            result_tuple
            if any(a is not b for a, b in zip(result_tuple, tuple_value))
            else cast(Any, value)
        )
    return value


def _cache_tools_token_count(
    tools_id: int,
    fingerprint: tuple[int, ...],
    counts: dict[bool, int],
) -> None:
    with _TOOLS_TOKEN_CACHE_LOCK:
        cached = _TOOLS_TOKEN_CACHE.get(tools_id)
        if cached is not None and cached[0] == fingerprint:
            counts = {**cached[1], **counts}
        if (
            tools_id not in _TOOLS_TOKEN_CACHE
            and len(_TOOLS_TOKEN_CACHE) >= _TOOLS_TOKEN_CACHE_MAX_ENTRIES
        ):
            _TOOLS_TOKEN_CACHE.pop(next(iter(_TOOLS_TOKEN_CACHE)))
        _TOOLS_TOKEN_CACHE[tools_id] = (fingerprint, counts)


def _estimate_tools_tokens(
    enc: Encoding,
    tools: list[dict[str, Any]],
    *,
    leading_separator: bool,
) -> int:
    tools_id = id(tools)
    fingerprint = tuple(id(tool) for tool in tools)
    with _TOOLS_TOKEN_CACHE_LOCK:
        cached = _TOOLS_TOKEN_CACHE.get(tools_id)
        if cached and cached[0] == fingerprint:
            token_count = cached[1].get(leading_separator)
            if token_count is not None:
                return token_count
            counts = dict(cached[1])
        else:
            counts = {}

    rendered = json.dumps(tools, ensure_ascii=False)
    if leading_separator:
        rendered = "\n" + rendered
    token_count = len(enc.encode_ordinary(rendered))
    counts[leading_separator] = token_count
    _cache_tools_token_count(tools_id, fingerprint, counts)
    return token_count


def _tag_regex(tags: tuple[str, ...]) -> str:
    return rf"(?:{'|'.join(re.escape(tag) for tag in tags)})"


_THINKING_TAGS = ("think", "thinking", "thought")
_THINKING_TAG = _tag_regex(_THINKING_TAGS)
_INLINE_SELF_CLOSING_THINKING_TAG = r"(?:thinking)"
_THINKING_TAG_PREFIX = "|".join(
    sorted(
        {re.escape(tag[:i]) for tag in _THINKING_TAGS for i in range(1, len(tag) + 1)},
        key=len,
        reverse=True,
    )
)
_PARTIAL_THINKING_TAG = rf"</?(?:{_THINKING_TAG_PREFIX})>?"
_PARTIAL_CONTROL_TAG = (
    rf"{_PARTIAL_THINKING_TAG}|"
    r"<\|?(?:c|ch|cha|chan|chann|channe|channel)(?:\|?>?)?"
)

_THINK_OPEN_PREFIXES = ("<think", "<thought")
_THINK_CLOSE_PREFIXES = ("</think", "</thought")
_CHANNEL_PREFIXES = ("<channel", "<|channel")
_TRAILING_TAG_WINDOW = 32

_CLOSED_THINK_RE: re.Pattern[str] = re.compile(
    rf"<(?P<tag>{_THINKING_TAG})>([\s\S]*?)</(?P=tag)>"
)
_UNCLOSED_LEADING_THINK_RE: re.Pattern[str] = re.compile(
    rf"^\s*<{_THINKING_TAG}>[\s\S]*$"
)
_LEADING_SELF_CLOSING_THINKING_RE: re.Pattern[str] = re.compile(
    rf"^\s*<{_INLINE_SELF_CLOSING_THINKING_TAG}/>\s*"
)
_INLINE_SELF_CLOSING_THINKING_RE: re.Pattern[str] = re.compile(
    rf"<{_INLINE_SELF_CLOSING_THINKING_TAG}/>"
)
_MALFORMED_THINK_OPEN_RE: re.Pattern[str] = re.compile(
    rf"<{_THINKING_TAG}(?![A-Za-z0-9_\-:>/])"
)
_LEADING_THINK_CLOSE_RE: re.Pattern[str] = re.compile(
    rf"^\s*</{_THINKING_TAG}>\s*"
)
_THINK_CLOSE_RE: re.Pattern[str] = re.compile(rf"</{_THINKING_TAG}>")
_LEADING_CHANNEL_RE: re.Pattern[str] = re.compile(r"^\s*<\|?channel\|?>\s*")
_TRAILING_PARTIAL_CONTROL_TAG_RE: re.Pattern[str] = re.compile(
    rf"(?:{_PARTIAL_CONTROL_TAG})$"
)
_STANDALONE_ANGLE_RE: re.Pattern[str] = re.compile(r"^\s*<\|?$")

_LEADING_REASONING_SELF_CLOSING_RE: re.Pattern[str] = re.compile(
    rf"^\s*<{_THINKING_TAG}/>\s*"
)
_REASONING_SELF_CLOSING_RE: re.Pattern[str] = re.compile(rf"<{_THINKING_TAG}/>")
_LEADING_REASONING_OPEN_RE: re.Pattern[str] = re.compile(
    rf"^\s*<{_THINKING_TAG}>\s*"
)
_TRAILING_PARTIAL_THINKING_RE: re.Pattern[str] = re.compile(
    rf"(?:{_PARTIAL_THINKING_TAG})$"
)


def _first_non_ws_index(text: str) -> int:
    i = 0
    n = len(text)
    while i < n and text[i].isspace():
        i += 1
    return i


def _strip_trailing_ws_tag(text: str, pattern: re.Pattern[str]) -> str:
    end = len(text)
    while end > 0 and text[end - 1].isspace():
        end -= 1
    lt_pos = text.rfind("<", max(0, end - _TRAILING_TAG_WINDOW), end)
    if lt_pos == -1:
        return text
    match = pattern.match(text, lt_pos, end)
    if match is None or match.end() != end:
        return text
    while lt_pos > 0 and text[lt_pos - 1].isspace():
        lt_pos -= 1
    return text[:lt_pos]


def _strip_trailing_partial_tag(
    text: str,
    pattern: re.Pattern[str],
    *,
    strip_leading_ws: bool,
) -> str:
    end = len(text) - 1 if text.endswith("\n") else len(text)
    lt_pos = text.rfind("<", max(0, end - _TRAILING_TAG_WINDOW), end)
    if lt_pos == -1:
        return text
    match = pattern.match(text, lt_pos)
    if match is None:
        return text
    cut = lt_pos
    if strip_leading_ws:
        while cut > 0 and text[cut - 1].isspace():
            cut -= 1
    return text[:cut] + text[match.end() :]


def _extract_closed_think(text: str) -> str | None:
    if "<th" not in text or "</th" not in text:
        return None
    if "<think" not in text and "<thought" not in text:
        return None
    parts: list[str] = []
    for m in _CLOSED_THINK_RE.finditer(text):
        parts.append(m.group(2).strip())
    return "\n\n".join(parts) if parts else None


def strip_think(text: str) -> str:
    if "<" not in text:
        return text.strip()
    if "<th" in text and ("<think" in text or "<thought" in text):
        if "</th" in text:
            text = _CLOSED_THINK_RE.sub("", text)
        start = _first_non_ws_index(text)
        if start < len(text) and text.startswith(_THINK_OPEN_PREFIXES, start):
            text = _UNCLOSED_LEADING_THINK_RE.sub("", text, count=1)
            if text and text.startswith("<thinking/>", start):
                text = _LEADING_SELF_CLOSING_THINKING_RE.sub("", text, count=1)
        text = _strip_trailing_ws_tag(text, _INLINE_SELF_CLOSING_THINKING_RE)
        if "<th" in text and ("<think" in text or "<thought" in text):
            text = _MALFORMED_THINK_OPEN_RE.sub("", text)
    start = _first_non_ws_index(text)
    if start < len(text) and text.startswith(_THINK_CLOSE_PREFIXES, start):
        text = _LEADING_THINK_CLOSE_RE.sub("", text, count=1)
    text = _strip_trailing_ws_tag(text, _THINK_CLOSE_RE)
    start = _first_non_ws_index(text)
    if start < len(text) and text.startswith(_CHANNEL_PREFIXES, start):
        text = _LEADING_CHANNEL_RE.sub("", text, count=1)
    text = _strip_trailing_partial_tag(
        text, _TRAILING_PARTIAL_CONTROL_TAG_RE, strip_leading_ws=False
    )
    start = _first_non_ws_index(text)
    if len(text) - start <= 3 and start < len(text) and text[start] == "<":
        text = _STANDALONE_ANGLE_RE.sub("", text, count=1)
    return text.strip()


def strip_reasoning_tags(text: object) -> str:
    if not isinstance(text, str):
        return ""
    if "<" not in text:
        return text.strip()
    start = _first_non_ws_index(text)
    if start < len(text) and text.startswith(_THINK_OPEN_PREFIXES, start):
        text = _LEADING_REASONING_SELF_CLOSING_RE.sub("", text, count=1)
    text = _strip_trailing_ws_tag(text, _REASONING_SELF_CLOSING_RE)
    start = _first_non_ws_index(text)
    if start < len(text) and text.startswith(_THINK_OPEN_PREFIXES, start):
        text = _LEADING_REASONING_OPEN_RE.sub("", text, count=1)
    text = _strip_trailing_ws_tag(text, _THINK_CLOSE_RE)
    text = _strip_trailing_partial_tag(
        text, _TRAILING_PARTIAL_THINKING_RE, strip_leading_ws=True
    )
    return text.strip()


def extract_think(text: str) -> tuple[str | None, str]:
    if "<" not in text:
        return None, text.strip()
    return _extract_closed_think(text), strip_think(text)


class IncrementalThinkExtractor:
    __slots__ = ("_emitted",)

    def __init__(self) -> None:
        self._emitted = ""

    def reset(self) -> None:
        self._emitted = ""

    async def feed(self, buf: str, emit: Any) -> bool:
        thinking = _extract_closed_think(buf)
        if not thinking or thinking == self._emitted:
            return False
        new = thinking[len(self._emitted) :]
        if not new.strip():
            return False
        self._emitted = thinking
        await emit(new)
        return True


def extract_reasoning(
    reasoning_content: str | None,
    thinking_blocks: list[dict[str, Any]] | None,
    content: str | None,
) -> tuple[str | None, str | None]:
    if reasoning_content:
        return strip_reasoning_tags(reasoning_content), strip_think(content) if content else content
    if thinking_blocks:
        parts = [
            strip_reasoning_tags(tb.get("thinking", ""))
            for tb in thinking_blocks
            if tb.get("type") == "thinking"
        ]
        joined = "\n\n".join(p for p in parts if p)
        return (joined or None), strip_think(content) if content else content
    if content:
        return extract_think(content)
    return None, content


def detect_image_mime(data: bytes) -> str | None:
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


# Audio formats supported by OpenAI input_audio block
_AUDIO_MIME_COMPAT = {"audio/wav", "audio/mpeg", "audio/mp3", "audio/aac",
                      "audio/ogg", "audio/flac", "audio/x-m4a", "audio/mp4"}

# Map MIME types to the format token expected by OpenAI-compatible input_audio APIs.
_AUDIO_FORMAT_MAP: dict[str, str] = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/x-m4a": "m4a",
    "audio/mp4": "m4a",
}


def detect_audio_mime(data: bytes, filename: str = "") -> str | None:
    """Detect audio MIME type from magic bytes; fallback to filename guess."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if data[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2", b"\xff\xfa"):
        return "audio/mpeg"
    if data[:4] == b"fLaC":
        return "audio/flac"
    if data[:4] == b"OggS":
        return "audio/ogg"
    if len(data) > 8 and data[4:8] == b"ftyp":
        # Only claim audio for M4A-specific brands; avoid matching MP4 video.
        brand = data[8:12]
        if brand in (b"M4A ", b"M4AB", b"M4AC"):
            return "audio/x-m4a"
    if filename:
        import mimetypes as _mt
        guessed = _mt.guess_type(filename)[0]
        if guessed and guessed.startswith("audio/"):
            return guessed
    return None


def audio_mime_compat(mime: str | None) -> bool:
    """Check if the audio MIME is compatible with OpenAI input_audio block."""
    if not mime:
        return False
    return mime in _AUDIO_MIME_COMPAT


def audio_format_for_api(mime: str) -> str:
    """Convert an audio MIME type to the format token expected by the API.

    Falls back to the subtype portion of the MIME (e.g. "x-m4a" from
    "audio/x-m4a") when no explicit mapping exists.
    """
    if not mime:
        return "wav"
    return _AUDIO_FORMAT_MAP.get(mime, mime.split("/")[-1])


# Video formats commonly supported by LLM APIs (data URI inline)
_VIDEO_MIME_COMPAT = {
    "video/mp4", "video/quicktime", "video/x-m4v",
    "video/webm", "video/x-matroska",
}


def video_mime_compat(mime: str | None) -> bool:
    """Check if the video MIME is in the commonly-supported set."""
    if not mime:
        return False
    return mime in _VIDEO_MIME_COMPAT


def build_image_content_blocks(
    raw: bytes, mime: str, path: str, label: str
) -> list[dict[str, Any]]:
    b64 = base64.b64encode(raw).decode()
    return [
        {
            "type": "image_url",
            "image_url": {"url": f"data:{mime};base64,{b64}"},
            "_meta": {"path": path},
        },
        {"type": "text", "text": label},
    ]


_UNSAFE_CHARS = re.compile(r'[<>:"/\\|?*]')
_TOOL_RESULTS_DIR = ".nanobot/tool-results"
_TOOL_RESULT_RETENTION_SECS = 7 * 24 * 60 * 60
_TOOL_RESULT_MAX_BUCKETS = 32
_TRUNCATED_SUFFIX = "\n... (truncated)"


def safe_filename(name: str) -> str:
    return _UNSAFE_CHARS.sub("_", name).strip()


def media_placeholder(block: dict[str, Any]) -> dict[str, str]:
    metadata: dict[str, Any] = block.get("_meta") or {}
    path = metadata.get("path")
    label = "audio" if block["type"] == "input_audio" else "video"
    return {"type": "text", "text": f"[{label}: {path}]" if path else f"[{label}]"}


def image_placeholder_text(path: str | None, *, empty: str = "[image]") -> str:
    return f"[image: {path}]" if path else empty


def truncate_text(text: str, max_chars: int) -> str:
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    return text[:max_chars] + _TRUNCATED_SUFFIX


def recent_message_start_index(
    messages: list[dict[str, Any]],
    max_messages: int,
    *,
    extend_to_user: bool = False,
) -> int:
    if max_messages <= 0:
        return len(messages)
    start_idx = max(0, len(messages) - max_messages)
    if not extend_to_user or len(messages) <= max_messages:
        return start_idx
    def is_turn(i: int) -> bool:
        return messages[i].get("role") == "user" and not messages[i].get("_command")

    if any(is_turn(i) for i in range(start_idx, len(messages))):
        return start_idx

    recovered_user = next(
        (i for i in range(start_idx - 1, -1, -1) if is_turn(i)),
        None,
    )
    if recovered_user is None:
        return start_idx
    if recovered_user > 0 and messages[recovered_user - 1].get("_channel_delivery"):
        return recovered_user - 1
    return recovered_user


def message_content_blocks(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return [] if value is None else [{"type": "text", "text": str(value)}]
    return [
        cast(dict[str, Any], item) if isinstance(item, dict) else {"type": "text", "text": str(item)}
        for item in cast(list[Any], value)
    ]


def find_legal_message_start(messages: list[dict[str, Any]]) -> int:
    declared: set[str] = set()
    start = 0
    for i, msg in enumerate(messages):
        role = msg.get("role")
        if role == "assistant":
            for raw_call in cast(list[object], msg.get("tool_calls") or []):
                tool_call = cast(dict[str, Any], raw_call) if isinstance(raw_call, dict) else None
                if tool_call is not None and tool_call.get("id"):
                    declared.add(str(tool_call["id"]))
        elif role == "tool":
            tid = msg.get("tool_call_id")
            if tid and str(tid) not in declared:
                start = i + 1
                declared.clear()
    return start


def stringify_text_blocks(content: list[object]) -> str | None:
    parts: list[str] = []
    for raw_block in content:
        if not isinstance(raw_block, dict):
            return None
        block = cast(dict[str, Any], raw_block)
        if block.get("type") != "text":
            return None
        text = block.get("text")
        if not isinstance(text, str):
            return None
        parts.append(text)
    return "\n".join(parts)


def _tool_result_preview(content: str, budget: int, marker: str) -> str:
    if budget < 3:
        return content[:budget - 1] + "…"
    if budget < len(marker) + 2:
        marker = "…"
    available = budget - len(marker)
    tail_chars = min(1200, max(1, available // 4))
    return content[:available - tail_chars] + marker + content[-tail_chars:]


def _bucket_mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _cleanup_tool_result_buckets(root: Path, current_bucket: Path) -> None:
    siblings = [path for path in root.iterdir() if path.is_dir() and path != current_bucket]
    cutoff = time.time() - _TOOL_RESULT_RETENTION_SECS
    for path in siblings:
        if _bucket_mtime(path) < cutoff:
            shutil.rmtree(path, ignore_errors=True)
    keep = max(_TOOL_RESULT_MAX_BUCKETS - 1, 0)
    siblings = [path for path in siblings if path.exists()]
    if len(siblings) <= keep:
        return
    siblings.sort(key=_bucket_mtime, reverse=True)
    for path in siblings[keep:]:
        shutil.rmtree(path, ignore_errors=True)


def _persist_tool_result(
    workspace: Path, session_key: str | None, tool_call_id: str, content: str,
) -> Path:
    root = ensure_dir(workspace / _TOOL_RESULTS_DIR)
    bucket = ensure_dir(root / safe_filename(session_key or "default"))
    try:
        _cleanup_tool_result_buckets(root, bucket)
    except Exception:
        logger.exception("Failed to clean stale tool result buckets in {}", root)
    path = bucket / f"{safe_filename(tool_call_id)}.txt"
    if not path.exists():
        _write_text_atomic(path, content)
    return path.resolve()


def maybe_persist_tool_result(
    workspace: Path | None,
    session_key: str | None,
    tool_call_id: str,
    content: str,
    *,
    max_chars: int,
) -> str:
    if max_chars <= 0 or len(content) <= max_chars:
        return content
    if workspace is None:
        return _tool_result_preview(content, max_chars, "\n[truncated; not saved]\n")

    try:
        path = _persist_tool_result(workspace, session_key, tool_call_id, content)
    except Exception:
        logger.exception(
            "Tool result persist failed for {} in {}; using inline preview",
            tool_call_id, session_key or "default",
        )
        return _tool_result_preview(content, max_chars, "\n[truncated; save failed]\n")

    header = (
        f"[tool output persisted]\n"
        f"Full output saved to workspace path: {path}\n"
        f"Original size: {len(content)} chars\nPreview:\n"
    )
    footer = (
        "\n...\nPreview is also truncated."
        "\nResult truncated. Read the saved file if you need the complete output."
    )
    budget = max_chars - len(header) - len(footer)
    if budget < 3:
        return f"[truncated: {path}]"
    return header + _tool_result_preview(content, budget, "\n...\n") + footer


def split_message(content: str, max_len: int = 2000) -> list[str]:
    if not content:
        return []
    size = len(content)
    if size <= max_len or max_len <= 0:
        return [content]

    chunks: list[str] = []
    start = 0
    while start + max_len < size:
        end = start + max_len
        newline = content.rfind("\n", start, end)
        if newline < 0:
            space = content.rfind(" ", start, end)
            if space > start and not content[start:space].isspace():
                end = space
            if not content.startswith("\r\n", end - 1):
                chunk = content[start:end]
                start = end
                if not chunk.isspace():
                    chunks.append(chunk)
                    if gap := re.compile(r"[ \t]+(?:\r?\n)?|\r?\n").match(content, start):
                        start = gap.end()
                continue
            newline = end
        end = newline - 1 if newline > start and content[newline - 1] == "\r" else newline
        chunk = content[start:end]
        if chunk and not chunk.isspace():
            chunks.append(chunk)
        start = newline + 1

    tail = content[start:]
    if tail and not tail.isspace():
        chunks.append(tail)
    return chunks or [content[:max_len]]


def build_assistant_message(
    content: str | None,
    tool_calls: list[dict[str, Any]] | None = None,
    reasoning_content: str | None = None,
    thinking_blocks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    msg: dict[str, Any] = {"role": "assistant", "content": content or ""}
    if tool_calls:
        msg["tool_calls"] = tool_calls
    if reasoning_content is not None or thinking_blocks:
        msg["reasoning_content"] = (
            strip_reasoning_tags(reasoning_content)
            if reasoning_content is not None
            else ""
        )
    if thinking_blocks:
        msg["thinking_blocks"] = thinking_blocks
    return msg


def estimate_prompt_tokens(
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
    *,
    prefix: PromptPrefix | None = None,
) -> int:
    parts: list[str] = []
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for raw_part in cast(list[object], content):
                part = cast(dict[str, Any], raw_part) if isinstance(raw_part, dict) else None
                if part is not None and part.get("type") == "text":
                    text = part.get("text", "")
                    if isinstance(text, str) and text:
                        parts.append(text)

        tc = msg.get("tool_calls")
        if tc:
            parts.append(json.dumps(tc, ensure_ascii=False))

        rc = msg.get("reasoning_content")
        if isinstance(rc, str) and rc:
            parts.append(rc)

        for key in ("name", "tool_call_id"):
            value = msg.get(key)
            if isinstance(value, str) and value:
                parts.append(value)

    message_payload = "\n".join(parts)
    per_message_overhead = len(messages) * 4
    enc = _get_token_encoding()
    tool_tokens = _estimate_tools_tokens(enc, tools, leading_separator=bool(parts)) if tools else 0
    message_tokens = 0
    if message_payload:
        message_tokens = prefix.count(enc, message_payload) if prefix else len(enc.encode_ordinary(message_payload))
    return message_tokens + tool_tokens + per_message_overhead


def estimate_message_tokens(message: dict[str, Any]) -> int:
    content = message.get("content")
    parts: list[str] = []
    if isinstance(content, str):
        parts.append(content)
    elif isinstance(content, list):
        for raw_part in cast(list[object], content):
            part = cast(dict[str, Any], raw_part) if isinstance(raw_part, dict) else None
            if part is not None and part.get("type") == "text":
                text = part.get("text", "")
                if isinstance(text, str) and text:
                    parts.append(text)
            else:
                parts.append(json.dumps(raw_part, ensure_ascii=False))
    elif content is not None:
        parts.append(json.dumps(content, ensure_ascii=False))

    for key in ("name", "tool_call_id"):
        value = message.get(key)
        if isinstance(value, str) and value:
            parts.append(value)
    if message.get("tool_calls"):
        parts.append(json.dumps(message["tool_calls"], ensure_ascii=False))

    rc = message.get("reasoning_content")
    if isinstance(rc, str) and rc:
        parts.append(rc)

    payload = "\n".join(parts)
    if not payload:
        return 4
    return len(_get_token_encoding().encode_ordinary(payload)) + 4


def estimate_prompt_tokens_chain(
    provider: object,
    model: str | None,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
    *,
    prefix: PromptPrefix | None = None,
) -> tuple[int, str]:
    provider_counter = getattr(provider, "estimate_prompt_tokens", None)
    if callable(provider_counter):
        with suppress(Exception):
            tokens, source = cast(tuple[object, object], provider_counter(messages, tools, model))
            if isinstance(tokens, (int, float)) and tokens > 0:
                return int(tokens), str(source or "provider_counter")
    return estimate_prompt_tokens(messages, tools, prefix=prefix), "tiktoken"


def sync_workspace_templates(workspace: Path, silent: bool = False) -> list[str]:
    from importlib.resources import files as pkg_files

    try:
        tpl = pkg_files("nanobot") / "templates"
    except Exception:
        return []
    if not tpl.is_dir():
        return []

    added: list[str] = []

    def _write(src: Any, dest: Path) -> None:
        content = src.read_text(encoding="utf-8") if src else ""
        if dest.exists():
            return
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")
        added.append(str(dest.relative_to(workspace)))

    for item in tpl.iterdir():
        if item.name.endswith(".md") and not item.name.startswith("."):
            _write(item, workspace / item.name)
    _write(tpl / "memory" / "MEMORY.md", workspace / "memory" / "MEMORY.md")
    _write(tpl / "prompts" / "README.md", workspace / "prompts" / "README.md")
    _write(None, workspace / "memory" / "history.jsonl")
    (workspace / "skills").mkdir(exist_ok=True)

    if added and not silent:
        from rich.console import Console

        for name in added:
            Console().print(f"  [dim]Created {name}[/dim]")

    try:
        from nanobot.utils.gitstore import GitStore

        GitStore.for_memory(workspace).init()
    except Exception:
        logger.exception("Failed to initialize git store for {}", workspace)

    return added


def load_bundled_template(template_name: str) -> str | None:
    from importlib.resources import files as pkg_files

    with suppress(Exception):
        tpl = pkg_files("nanobot") / "templates" / template_name
        if tpl.is_file():
            return tpl.read_text(encoding="utf-8")
    return None
