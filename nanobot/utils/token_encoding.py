from __future__ import annotations

import hashlib
from base64 import b64decode
from dataclasses import dataclass
from importlib.resources import files
from threading import Lock
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import tiktoken

_CL100K_SHA256 = "223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7"
_encoding: tiktoken.Encoding | None = None
_lock = Lock()


@dataclass(slots=True)
class PromptPrefix:
    length: int = 0
    digest: bytes = b""
    tokens: int = 0

    def count(self, enc: tiktoken.Encoding, text: str) -> int:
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
        return hashlib.sha256(text[:end].encode(errors="surrogatepass")).digest()


def _build_encoding() -> tiktoken.Encoding:
    import gzip

    from tiktoken import Encoding

    vocab = files("nanobot").joinpath("assets", "cl100k_base.tiktoken.gz")
    data = gzip.decompress(vocab.read_bytes())
    if hashlib.sha256(data).hexdigest() != _CL100K_SHA256:
        raise ValueError("Bundled cl100k_base vocabulary checksum mismatch")
    ranks: dict[bytes, int] = {}
    for line in data.splitlines():
        token, rank = line.split()
        ranks[b64decode(token)] = int(rank)

    return Encoding(
        name="cl100k_base",
        pat_str=(
            r"'(?i:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?+\p{L}++|\p{N}{1,3}+"
            r"| ?[^\s\p{L}\p{N}]++[\r\n]*+|\s++$|\s*[\r\n]|\s+(?!\S)|\s"
        ),
        mergeable_ranks=ranks,
        special_tokens={
            "<|endoftext|>": 100257,
            "<|fim_prefix|>": 100258,
            "<|fim_middle|>": 100259,
            "<|fim_suffix|>": 100260,
            "<|endofprompt|>": 100276,
        },
    )


def get_token_encoding() -> tiktoken.Encoding:
    global _encoding
    with _lock:
        if _encoding is None:
            try:
                _encoding = _build_encoding()
            except Exception as exc:
                raise RuntimeError(f"Failed to load tiktoken tokenizer: {exc}") from exc
        return _encoding


def token_encoding_loaded() -> bool:
    return _encoding is not None


def release_token_encoding() -> None:
    global _encoding
    with _lock:
        _encoding = None
