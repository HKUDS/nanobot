from __future__ import annotations

import os
from threading import Lock, Thread
from typing import TYPE_CHECKING

from loguru import logger

if TYPE_CHECKING:
    import tiktoken

_encoding: tiktoken.Encoding | None = None
_warmup_thread: Thread | None = None
_warmup_lock = Lock()


def _build_encoding() -> tiktoken.Encoding:
    # get_encoding() pins its result in tiktoken's process-wide registry.
    # Use the same bundled constructor and disk cache, but own the live vocabulary.
    from tiktoken import Encoding
    from tiktoken_ext.openai_public import cl100k_base  # pyright: ignore[reportMissingTypeStubs]

    return Encoding(**cl100k_base())  # pyright: ignore[reportArgumentType]  # Unannotated constructor kwargs.


def _load_encoding() -> None:
    global _encoding
    try:
        if "TIKTOKEN_CACHE_DIR" not in os.environ and "DATA_GYM_CACHE_DIR" not in os.environ:
            from nanobot.config.paths import get_data_dir

            os.environ.setdefault("TIKTOKEN_CACHE_DIR", str(get_data_dir() / "cache" / "tiktoken"))
        encoding = _build_encoding()
        with _warmup_lock:
            _encoding = encoding
    except Exception as exc:
        logger.warning(
            "Token encoding unavailable ({}); using UTF-8 byte estimates until restart.", exc,
        )


def warmup_token_encoding() -> None:
    """Start at most one background load for this residency period."""
    global _warmup_thread
    with _warmup_lock:
        if _warmup_thread is not None:
            return
        # A stalled upstream download must not hold up asyncio's executor shutdown.
        _warmup_thread = Thread(target=_load_encoding, name="nanobot-tokenizer", daemon=True)
        try:
            _warmup_thread.start()
        except Exception as exc:
            logger.warning(
                "Token encoding unavailable ({}); using UTF-8 byte estimates until restart.", exc,
            )


def get_token_encoding() -> tiktoken.Encoding | None:
    """Return immediately, using byte estimates while loading or after failure."""
    encoding = _encoding
    if encoding is None:
        warmup_token_encoding()
    return encoding


def token_encoding_loaded() -> bool:
    return _encoding is not None


def release_token_encoding() -> None:
    """Drop our reference without disturbing in-flight readers or a pending load."""
    global _encoding, _warmup_thread
    with _warmup_lock:
        if _encoding is not None:
            _encoding = None
            _warmup_thread = None
