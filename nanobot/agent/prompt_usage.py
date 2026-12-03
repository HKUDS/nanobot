"""Reuse a provider's measured input usage only for the exact prompt it covered."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Self, TypeGuard, cast

from nanobot.utils.helpers import estimate_prompt_tokens, estimate_prompt_tokens_chain

if TYPE_CHECKING:
    from nanobot.providers.base import LLMProvider

PROMPT_USAGE_PREFIX_KEY = "_prompt_usage_prefix"

_ENCODER = json.JSONEncoder(separators=(",", ":"), allow_nan=False)
_FIELDS = {"digest", "message_count", "input_tokens"}


def _digest(
    provider: str, model: str, tools: list[dict[str, Any]] | None, messages: list[dict[str, Any]],
) -> str:
    # Fixed JSON framing, but preserve insertion order: nested tool properties
    # can be presented to the model in the order supplied by the caller.
    digest = hashlib.sha256(_ENCODER.encode([provider, model, tools]).encode("ascii"))
    for message in messages:
        digest.update(b"\n")  # JSON strings escape literal newlines.
        # Replay reconstructs attribution in _meta; the provider strips this envelope.
        visible = {k: v for k, v in message.items() if k != "_meta"} if "_meta" in message else message
        digest.update(_ENCODER.encode(visible).encode("ascii"))
    return digest.hexdigest()


def _is_count(value: object) -> TypeGuard[int]:
    return type(value) is int and 0 <= value <= 2**31 - 1


@dataclass(frozen=True, slots=True)
class PromptUsagePrefix:
    """A fixed-size fingerprint and usage measurement, without prompt payloads."""

    digest: str
    message_count: int
    input_tokens: int

    @classmethod
    def capture(
        cls, *, provider: str, model: str, messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None, input_tokens: int,
    ) -> Self:
        if not _is_count(input_tokens) or not _is_count(len(messages)):
            raise ValueError("Prompt usage counts must be nonnegative 32-bit signed integers")
        return cls(_digest(provider, model, tools, messages), len(messages), input_tokens)

    def estimate(
        self, *, provider: str, model: str, messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
    ) -> int | None:
        if len(messages) < self.message_count:
            return None
        exact_length = len(messages) == self.message_count
        prefix = messages if exact_length else messages[:self.message_count]
        if _digest(provider, model, tools, prefix) != self.digest:
            return None
        if exact_length:
            return self.input_tokens
        return self.input_tokens + estimate_prompt_tokens(messages[self.message_count:], tools=None)

    def to_dict(self) -> dict[str, str | int]:
        return {
            "digest": self.digest,
            "message_count": self.message_count,
            "input_tokens": self.input_tokens,
        }

    @classmethod
    def from_dict(cls, value: object) -> Self | None:
        if not isinstance(value, dict):
            return None
        data = cast(dict[object, object], value)
        if data.keys() != _FIELDS:
            return None
        digest, count, tokens = data["digest"], data["message_count"], data["input_tokens"]
        if not isinstance(digest, str) or re.fullmatch("[0-9a-f]{64}", digest) is None:
            return None
        if not _is_count(count) or not _is_count(tokens):
            return None
        return cls(digest, count, tokens)


def estimate_with_prefix(
    prefix: PromptUsagePrefix | None, provider: LLMProvider, model: str,
    messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None,
) -> tuple[int, str]:
    """Prefer reported input for a verified prefix; otherwise count the full request."""
    if prefix is not None:
        estimate = prefix.estimate(
            provider=provider.provider_name, model=model, messages=messages, tools=tools,
        )
        if estimate is not None:
            return estimate, "reported input plus delta"
    return estimate_prompt_tokens_chain(provider, model, messages, tools)
