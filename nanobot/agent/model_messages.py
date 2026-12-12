"""Shared projection of transcript rows for chat and archive requests."""

from __future__ import annotations

from typing import Any, cast

from nanobot.providers.conversation_state import allows_conversation_message_merge
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_MESSAGE_META,
    detach_runtime_context,
    reattach_runtime_context,
)
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.summary import SUMMARY_CONTINUATION_TEXT


def message_content_blocks(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return [] if value is None else [{"type": "text", "text": str(value)}]
    return [
        cast(dict[str, Any], item) if isinstance(item, dict) else {"type": "text", "text": str(item)}
        for item in cast(list[Any], value)
    ]


def _merge_content(left: Any, right: Any) -> str | list[dict[str, Any]]:
    if isinstance(left, str) and isinstance(right, str):
        return f"{left}\n\n{right}" if left else right
    return message_content_blocks(left) + message_content_blocks(right)


def _message_meta(message: dict[str, Any]) -> dict[str, Any]:
    meta = message.get("_meta")
    return cast(dict[str, Any], meta) if isinstance(meta, dict) else {}


def _split_runtime_context(
    message: dict[str, Any], meta: dict[str, Any],
) -> tuple[Any, list[str], list[dict[str, Any]]] | None:
    content = message.get("content")
    marker = meta.get(RUNTIME_CONTEXT_MESSAGE_META)
    if isinstance(marker, dict):
        return detach_runtime_context(content, cast(dict[str, Any], marker))
    return content, [], []


def _mergeable(message: dict[str, Any]) -> bool:
    return (
        message.get("role") == "user"
        and message.get("content") != SUMMARY_CONTINUATION_TEXT
        and not is_hidden_history_message(message)
        and allows_conversation_message_merge(message)
    )


def merge_adjacent_users(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge only within the selected range; leave the source rows untouched."""
    prepared: list[dict[str, Any]] = []
    for message in messages:
        if not prepared or not _mergeable(message) or not _mergeable(prepared[-1]):
            prepared.append(message)
            continue
        merged = dict(prepared[-1])
        left_meta = _message_meta(merged)
        right_meta = _message_meta(message)
        left = _split_runtime_context(merged, left_meta)
        right = _split_runtime_context(message, right_meta)
        if left is None or right is None:
            merged["content"] = _merge_content(merged.get("content"), message.get("content"))
        else:
            left_content, left_sources, left_blocks = left
            right_content, right_sources, right_blocks = right
            content = _merge_content(left_content, right_content)
            if left_blocks or right_blocks:
                content, marker = reattach_runtime_context(
                    content, [*left_sources, *right_sources], [*left_blocks, *right_blocks],
                )
                merged["_meta"] = {**right_meta, **left_meta, RUNTIME_CONTEXT_MESSAGE_META: marker}
            merged["content"] = content
        prepared[-1] = merged
    return prepared
