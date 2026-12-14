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
    """Reconstruct surrogate pairs and replace unpaired surrogates.

    Lone UTF-16 surrogate code points (``U+D800``..``U+DFFF``) cannot be
    encoded as UTF-8 and cause ``UnicodeEncodeError`` when the message is
    serialized for an HTTP request body. This helper round-trips through
    UTF-16 to reconstruct genuine surrogate pairs (produced e.g. by Windows
    console input for emoji) and substitutes lone surrogates with
    ``U+FFFD``.

    Non-string inputs are returned unchanged so this helper is safe to call
    on arbitrary message payload leaves.
    """
    # Preserve clean strings by identity. ASCII needs no scan at all.
    if not isinstance(text, str) or text.isascii() or not _SURROGATE.search(text):
        return text
    return text.encode("utf-16-le", errors="surrogatepass").decode(
        "utf-16-le", errors="replace"
    )


def sanitize_surrogates_deep(value: Any) -> Any:
    """Recursively apply :func:`sanitize_surrogates` to every string leaf.

    Lists and dicts are rebuilt only when a nested string actually changes,
    so the common case (no surrogates present) returns the original object
    without allocations.
    """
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
    # ToolRegistry keeps the returned definitions list alive until the registry changes.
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


def strip_think(text: str) -> str:
    """Remove thinking blocks, unclosed trailing tags, and tokenizer-level
    template leaks occasionally emitted by some models (notably Gemma 4's
    Ollama renderer).

    Covers:
      1. Well-formed `<think>...</think>`, `<thinking>...</thinking>`,
         and `<thought>...</thought>` blocks.
      2. Streaming prefixes where the block is never closed.
      3. *Malformed* opening tags missing the `>` — e.g. `<think广场…`. The
         model sometimes emits the tag name directly followed by user-facing
         content with no delimiter; without this step the literal `<think`
         leaks into the rendered message.
      4. Harmony-style channel markers like `<channel|>` / `<|channel|>`
         **at the start of the text** — conservative to avoid eating
         explanatory prose that mentions these tokens.
      5. Orphan closing tags `</think>` / `</thinking>` / `</thought>`
         **at the very start or end of the text** only, for the same reason.
      6. Trailing partial control tags split across stream chunks, such as
         `<thi`, `<thin`, or `<tho`.

    Since this is also applied before persisting to history (memory.py),
    the edge-only stripping of (4) and (5) is deliberate: stripping those
    tokens mid-text would silently rewrite any message where a user or the
    assistant discusses the tokens themselves.
    """
    if "<" not in text:
        return text.strip()
    text = re.sub(rf"<(?P<tag>{_THINKING_TAG})>[\s\S]*?</(?P=tag)>", "", text)
    text = re.sub(rf"^\s*<{_THINKING_TAG}>[\s\S]*$", "", text)
    # Self-closing `<thinking/>` is an empty marker, not user-visible text.
    text = re.sub(rf"^\s*<{_INLINE_SELF_CLOSING_THINKING_TAG}/>\s*", "", text)
    text = re.sub(rf"\s*<{_INLINE_SELF_CLOSING_THINKING_TAG}/>\s*$", "", text)
    # Malformed opening tags: `<think` / `<thinking` / `<thought` where the next char is
    # NOT one that could continue a valid tag / identifier name. Explicitly
    # listing ASCII tag-name chars (letters, digits, `_`, `-`, `:`) plus
    # `>` / `/` — we can't use `\w` here because in Python's default
    # Unicode regex mode it matches CJK characters too, which would defeat
    # the primary fix for `<think广场…` leaks.
    text = re.sub(rf"<{_THINKING_TAG}(?![A-Za-z0-9_\-:>/])", "", text)
    text = re.sub(rf"^\s*</{_THINKING_TAG}>\s*", "", text)
    text = re.sub(rf"\s*</{_THINKING_TAG}>\s*$", "", text)
    # Edge-only channel markers (harmony / Gemma 4 variant leaks).
    text = re.sub(r"^\s*<\|?channel\|?>\s*", "", text)
    # Stream chunks may end in the middle of a control tag. Strip only known
    # control-token prefixes at the very end.
    partial_control_tag = (
        rf"{_PARTIAL_THINKING_TAG}|"
        r"<\|?(?:c|ch|cha|chan|chann|channe|channel)(?:\|?>?)?"
    )
    text = re.sub(rf"(?:{partial_control_tag})$", "", text)
    text = re.sub(r"^\s*<\|?$", "", text)
    return text.strip()


def strip_reasoning_tags(text: object) -> str:
    """Remove wrapper tags from text that is already known to be reasoning."""
    if not isinstance(text, str):
        return ""
    if "<" not in text:
        return text.strip()
    text = re.sub(rf"^\s*<{_THINKING_TAG}/>\s*", "", text)
    text = re.sub(rf"\s*<{_THINKING_TAG}/>\s*$", "", text)
    text = re.sub(rf"^\s*<{_THINKING_TAG}>\s*", "", text)
    text = re.sub(rf"\s*</{_THINKING_TAG}>\s*$", "", text)
    text = re.sub(rf"\s*(?:{_PARTIAL_THINKING_TAG})$", "", text)
    return text.strip()


def extract_think(text: str) -> tuple[str | None, str]:
    """Extract thinking content from inline thinking tags.

    Returns ``(thinking_text, cleaned_text)``. Only closed blocks are
    extracted; unclosed streaming prefixes are stripped from the cleaned
    text but not surfaced — :func:`strip_think` handles that case.
    """
    if "<" not in text:
        return None, text.strip()
    parts: list[str] = []
    for m in re.finditer(rf"<(?P<tag>{_THINKING_TAG})>([\s\S]*?)</(?P=tag)>", text):
        parts.append(m.group(2).strip())
    thinking = "\n\n".join(parts) if parts else None
    return thinking, strip_think(text)


class IncrementalThinkExtractor:
    """Stateful inline ``<think>`` extractor for streaming buffers.

    Streaming providers expose only a single content delta channel. When a
    model embeds reasoning in ``<think>...</think>`` blocks inside that
    channel, callers need to surface the reasoning incrementally as it
    arrives without re-emitting earlier text. This holds the "already
    emitted" cursor so the runner and the loop hook share one shape.
    """

    __slots__ = ("_emitted",)

    def __init__(self) -> None:
        self._emitted = ""

    def reset(self) -> None:
        self._emitted = ""

    async def feed(self, buf: str, emit: Any) -> bool:
        """Emit any new thinking text found in ``buf``.

        Returns True if anything was emitted this call. ``emit`` is an
        async callable taking a single string (typically
        ``hook.emit_reasoning``).
        """
        thinking, _ = extract_think(buf)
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
    """Return ``(reasoning_text, cleaned_content)`` from one model response.

    Single source of truth for "what reasoning did this response carry, and
    what answer text remains after we peel it out". Fallback order:

    1. Dedicated ``reasoning_content`` (DeepSeek-R1, Kimi, MiMo, OpenAI
       reasoning models, Bedrock).
    2. Anthropic ``thinking_blocks``.
    3. Inline ``<think>`` / ``<thought>`` blocks in ``content``.

    Only one source contributes per response; lower-priority sources are
    ignored if a higher-priority one is present, but inline ``<think>``
    tags are still stripped from ``content`` so they never leak into the
    final answer.
    """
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
    """Detect image MIME type from magic bytes, ignoring file extension."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def build_image_content_blocks(
    raw: bytes, mime: str, path: str, label: str
) -> list[dict[str, Any]]:
    """Build native image blocks plus a short text label."""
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
    """Replace unsafe path characters with underscores."""
    return _UNSAFE_CHARS.sub("_", name).strip()


def image_placeholder_text(path: str | None, *, empty: str = "[image]") -> str:
    """Build an image placeholder string."""
    return f"[image: {path}]" if path else empty


def truncate_text(text: str, max_chars: int) -> str:
    """Truncate text with a stable suffix."""
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    return text[:max_chars] + _TRUNCATED_SUFFIX


def truncate_text_to_tokens(text: str, max_tokens: int) -> str:
    """Truncate text to a cl100k_base token budget with a stable suffix."""
    if max_tokens <= 0:
        return text
    enc = _get_token_encoding()
    tokens = enc.encode_ordinary(text)
    if len(tokens) <= max_tokens:
        return text
    body_budget = max_tokens - len(enc.encode_ordinary(_TRUNCATED_SUFFIX))
    if body_budget <= 0:
        return enc.decode(tokens[:max_tokens])
    for candidate_budget in range(body_budget, -1, -1):
        result = enc.decode(tokens[:candidate_budget]) + _TRUNCATED_SUFFIX
        if len(enc.encode_ordinary(result)) <= max_tokens:
            return result
    return enc.decode(tokens[:max_tokens])


def recent_message_start_index(
    messages: list[dict[str, Any]],
    max_messages: int,
    *,
    extend_to_user: bool = False,
) -> int:
    """Return the start index for a recent replay window."""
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
    """Find the first index whose tool results have matching assistant calls."""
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
    """Fit both ends of oversized text and the omission marker in a positive budget."""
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
    """Bound one text block, saving the full output when possible.

    Only a complete file reference may exceed the per-block ``max_chars`` budget.
    """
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
    """Split at newlines, then words, then the channel limit; keep next-line indentation."""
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
            newline = end  # A hard cut between CR and LF consumes the whole delimiter.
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
    """Build a provider-safe assistant message with optional reasoning fields."""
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
    """Estimate prompt tokens contributed by one persisted message."""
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
    """Prefer the provider's counter; otherwise count locally with tiktoken."""
    provider_counter = getattr(provider, "estimate_prompt_tokens", None)
    if callable(provider_counter):
        with suppress(Exception):
            tokens, source = cast(tuple[object, object], provider_counter(messages, tools, model))
            if isinstance(tokens, (int, float)) and tokens > 0:
                return int(tokens), str(source or "provider_counter")
    return estimate_prompt_tokens(messages, tools, prefix=prefix), "tiktoken"


def sync_workspace_templates(workspace: Path, silent: bool = False) -> list[str]:
    """Sync bundled templates to workspace. Creates missing files without overwriting user files."""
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
    """Read a bundled template file from the nanobot package."""
    from importlib.resources import files as pkg_files

    with suppress(Exception):
        tpl = pkg_files("nanobot") / "templates" / template_name
        if tpl.is_file():
            return tpl.read_text(encoding="utf-8")
    return None
