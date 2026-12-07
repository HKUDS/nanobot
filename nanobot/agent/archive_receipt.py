"""Compact evidence of the last independent model request in a durable turn."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping, Sequence
from dataclasses import asdict
from itertools import islice
from typing import TYPE_CHECKING, Any, TypedDict, cast

from nanobot.session.manager import ARCHIVE_RECEIPT_KEY as ARCHIVE_RECEIPT_KEY

if TYPE_CHECKING:
    from nanobot.utils.llm_runtime import LLMRuntime


class ArchiveReceipt(TypedDict):
    provider_digest: str
    model: str
    request_digest: str
    message_count: int
    input_tokens: int


def _encode(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def _provider_digest(runtime: LLMRuntime) -> str | None:
    signature = runtime.snapshot_signature
    # These in-process selections don't identify the provider configuration.
    if not signature or signature[0] in ("model_override", "model_preset"):
        return None
    provider = runtime.provider
    return hashlib.sha256(_encode((
        type(provider).__module__, type(provider).__qualname__, getattr(provider, "provider_name", None),
        signature, runtime.model_preset, runtime.context_window_tokens, asdict(runtime.generation),
        runtime.model_options.to_dict(),
    ))).hexdigest()


def _request_digest(messages: Sequence[dict[str, Any]], count: int, tools: list[dict[str, Any]] | None) -> str:
    # Frame individual JSON records with NUL (always escaped within JSON). Only
    # the gateway envelope is ignored, as in LLMProvider's message sanitizer;
    # metadata inside content blocks can affect provider-side image preparation.
    digest = hashlib.sha256(_encode(tools))
    for message in islice(messages, count):
        digest.update(b"\0")
        # Rebuilding a tool row changes the insertion order of its envelope
        # fields, not their values. Preserve order within content and schemas.
        digest.update(_encode({key: message[key] for key in sorted(message) if key != "_meta"}))
    return digest.hexdigest()


def make_archive_receipt(
    runtime: LLMRuntime, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None, input_tokens: int,
) -> ArchiveReceipt | None:
    """Fingerprint an eligible request; a custom, unidentifiable payload opts out."""
    if not messages or type(input_tokens) is not int or input_tokens <= 0:
        return None
    try:
        identity = _provider_digest(runtime)
        if identity is None:
            return None
        return ArchiveReceipt(
            provider_digest=identity, model=runtime.model, request_digest=_request_digest(messages, len(messages), tools),
            message_count=len(messages), input_tokens=input_tokens,
        )
    except (TypeError, ValueError, RecursionError):
        return None


def match_archive_prefix(
    metadata: Mapping[str, Any], runtime: LLMRuntime, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None,
) -> tuple[int, int] | None:
    """Return (message count, reported input tokens) only for an exact rebuilt prefix."""
    raw = metadata.get(ARCHIVE_RECEIPT_KEY)
    if not isinstance(raw, dict):
        return None
    receipt = cast(dict[str, object], raw)
    if receipt.get("model") != runtime.model:
        return None
    count, tokens = receipt.get("message_count"), receipt.get("input_tokens")
    if type(count) is not int or not 0 < count <= len(messages) or type(tokens) is not int or tokens <= 0:
        return None
    try:
        identity = _provider_digest(runtime)
        if identity is None or identity != receipt.get("provider_digest"):
            return None
        if receipt.get("request_digest") == _request_digest(messages, count, tools):
            return count, tokens
    except (TypeError, ValueError, RecursionError):
        pass
    return None
