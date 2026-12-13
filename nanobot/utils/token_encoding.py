from __future__ import annotations

import hashlib
import os
from concurrent.futures import Future
from dataclasses import dataclass
from threading import Lock, Thread
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import tiktoken

_encoding: tiktoken.Encoding | None = None
_loading: Future[tiktoken.Encoding] | None = None
_lock = Lock()
_LOAD_TIMEOUT_SECONDS = 30


@dataclass(slots=True)
class PromptPrefix:
    """Reuse the stable part of the previous cl100k count within one run."""

    length: int = 0
    digest: bytes = b""
    tokens: int = 0

    def count(self, enc: tiktoken.Encoding, text: str) -> int:
        # cl100k splits after a newline followed by a non-space. Keep the
        # last line open: appending text can change its final token.
        start = self.length
        if start and (start >= len(text) or text[start].isspace() or self._digest(text, start) != self.digest):
            start = 0
        count = self.tokens if start else 0
        end = text.rfind("\n", start) + 1
        if end > start and end < len(text) and not text[end].isspace():
            count += len(enc.encode_ordinary(text[start:end]))
            self.length, self.digest, self.tokens = end, self._digest(text, end), count
            start = end
        return count + len(enc.encode_ordinary(text[start:]))

    @staticmethod
    def _digest(text: str, end: int) -> bytes:
        # Do not retain a second copy of a potentially large, private transcript.
        return hashlib.sha256(text[:end].encode(errors="surrogatepass")).digest()


def _build_encoding() -> tiktoken.Encoding:
    # Own the vocabulary instead of pinning it in tiktoken's process-wide registry.
    from tiktoken import Encoding
    from tiktoken_ext.openai_public import cl100k_base  # pyright: ignore[reportMissingTypeStubs]

    return Encoding(**cl100k_base())  # pyright: ignore[reportArgumentType]  # Unannotated constructor kwargs.


def _load_encoding(loading: Future[tiktoken.Encoding]) -> None:
    global _encoding
    try:
        if "TIKTOKEN_CACHE_DIR" not in os.environ and "DATA_GYM_CACHE_DIR" not in os.environ:
            from nanobot.config.paths import get_data_dir

            os.environ.setdefault("TIKTOKEN_CACHE_DIR", str(get_data_dir() / "cache" / "tiktoken"))
        encoding = _build_encoding()
    except Exception as exc:
        loading.set_exception(exc)
    else:
        with _lock:
            _encoding = encoding
            loading.set_result(encoding)


def get_token_encoding() -> tiktoken.Encoding:
    """Wait for one shared vocabulary load. A stalled download must not delay shutdown."""
    global _loading
    encoding = _encoding
    if encoding is not None:
        return encoding
    with _lock:
        if _loading is None:
            _loading = Future()
            try:
                Thread(target=_load_encoding, args=(_loading,), name="nanobot-tokenizer", daemon=True).start()
            except Exception as exc:
                _loading.set_exception(exc)
        loading = _loading
    try:
        error = loading.exception(timeout=_LOAD_TIMEOUT_SECONDS)
    except TimeoutError as exc:
        raise RuntimeError("Timed out waiting for tiktoken tokenizer") from exc
    if error is not None:
        raise RuntimeError(f"Failed to load tiktoken tokenizer: {error}") from error
    return loading.result()


def token_encoding_loaded() -> bool:
    return _encoding is not None


def release_token_encoding() -> None:
    """Drop our reference without disturbing in-flight readers or a pending load."""
    global _encoding, _loading
    with _lock:
        if _encoding is not None:
            _encoding = None
            _loading = None
