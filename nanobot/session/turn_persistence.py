from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from datetime import datetime
from typing import Any, Literal, cast

from loguru import logger

from nanobot.runtime_context import PublicTurnMessage, public_history_message
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.image_attachments import persist_user_image_blocks
from nanobot.session.manager import Session, SessionPolicy
from nanobot.session.message_metadata import persisted_message
from nanobot.session.recovery import (
    PENDING_FOLLOWUP_ID_KEY,
    PENDING_USER_TURN_KEY,
    PROVIDER_STATE_CHECKPOINT_VERSION,
    PROVIDER_STATE_CHECKPOINT_VERSION_KEY,
    RUNTIME_CHECKPOINT_KEY,
)
from nanobot.session.summary import SessionSummaryCheckpoint
from nanobot.utils.helpers import image_placeholder_text


def mark_pending_user_turn(session: Session) -> None:
    session.metadata[PENDING_USER_TURN_KEY] = True


def clear_pending_user_turn(session: Session) -> None:
    session.metadata.pop(PENDING_USER_TURN_KEY, None)


def clear_runtime_checkpoint(session: Session) -> None:
    session.metadata.pop(RUNTIME_CHECKPOINT_KEY, None)


def extract_tool_call_ids(tool_calls: object) -> list[str]:
    if not tool_calls or not isinstance(tool_calls, Iterable) or isinstance(tool_calls, (str, bytes, Mapping)):
        return []
    ids: list[str] = []
    for tc_value in cast(Iterable[object], tool_calls):
        if isinstance(tc_value, dict):
            call_id = cast(dict[str, Any], tc_value).get("id")
            if call_id:
                ids.append(str(call_id))
    return ids


def extract_declared_tool_call_ids(messages: Iterable[Mapping[str, Any]]) -> set[str]:
    declared: set[str] = set()
    for message in messages:
        if message.get("role") == "assistant":
            declared.update(extract_tool_call_ids(message.get("tool_calls")))
    return declared


def redact_persisted_tool_images(content: list[object]) -> list[object]:
    filtered: list[object] = []
    for block in content:
        if not isinstance(block, dict):
            filtered.append(block)
            continue

        block_data = cast(dict[str, Any], block)
        image_url = cast(dict[str, Any], block_data.get("image_url", {}))
        if block_data.get("type") == "image_url" and str(
            image_url.get("url", "")
        ).startswith("data:image/"):
            internal_meta = cast(dict[str, Any], block_data.get("_meta") or {})
            path = cast(str, internal_meta.get("path", ""))
            reference = {"type": "text", "text": image_placeholder_text(path)}
            if not filtered or filtered[-1] != reference:
                filtered.append(reference)
            continue

        filtered.append(block_data)

    return filtered


def append_turn_rows(
    session: Session,
    messages: list[dict[str, Any]],
    skip: int,
    *,
    boundary: int | None,
    input_persisted_early: bool,
    turn_latency_ms: int | None = None,
    store_images: bool = True,
    now_fn: Callable[[], datetime] | None = None,
) -> int | None:
    current_time = now_fn or datetime.now
    if boundary is not None and not skip - 1 <= boundary <= len(messages):
        logger.warning("Ignoring invalid summary boundary {} for {}", boundary, session.key)
        boundary = None
    replay_messages = session.replay_messages()
    declared_tool_call_ids = extract_declared_tool_call_ids(replay_messages)
    fulfilled_tool_call_ids = {
        str(m["tool_call_id"])
        for m in replay_messages
        if m.get("role") == "tool" and m.get("tool_call_id")
    }
    last_assistant_idx: int | None = None
    saved_followup_ids: set[str] = set()
    insert_at = session.total_message_count - int(input_persisted_early) if boundary == skip - 1 else None
    for message_index, message in enumerate(messages[skip:], start=skip):
        if message_index == boundary:
            insert_at = session.total_message_count

        entry = persisted_message(message)
        followup_id = entry.pop(PENDING_FOLLOWUP_ID_KEY, None)
        role, content = entry.get("role"), entry.get("content")
        if role == "assistant" and not content and not entry.get("tool_calls"):
            continue
        if role == "tool":
            tool_call_id = entry.get("tool_call_id")
            tool_call_id_str = str(tool_call_id) if tool_call_id else ""
            if (
                not tool_call_id_str
                or tool_call_id_str not in declared_tool_call_ids
                or tool_call_id_str in fulfilled_tool_call_ids
            ):
                logger.warning(
                    "Dropping invalid tool result {} from session {} during persistence",
                    tool_call_id_str or "(missing id)",
                    session.key,
                )
                continue
            fulfilled_tool_call_ids.add(tool_call_id_str)
            if isinstance(content, list):
                filtered = redact_persisted_tool_images(cast(list[object], content))
                if not filtered:
                    filtered = [
                        {"type": "text", "text": "[tool result omitted during persistence]"}
                    ]
                entry["content"] = filtered
        elif role == "user" and isinstance(content, list):
            if not content:
                continue
            entry["content"] = persist_user_image_blocks(
                cast(list[object], content),
                store_images=store_images and session.policy.persist,
            )
        entry.setdefault("timestamp", current_time().isoformat())
        session.messages.append(entry)
        if role == "user" and isinstance(followup_id, str) and followup_id:
            saved_followup_ids.add(followup_id)
        if role == "assistant":
            last_assistant_idx = len(session.messages) - 1
            declared_tool_call_ids.update(extract_tool_call_ids(entry.get("tool_calls")))
    if turn_latency_ms is not None and last_assistant_idx is not None:
        session.messages[last_assistant_idx]["latency_ms"] = int(turn_latency_ms)
    session.consumed_followup_ids |= saved_followup_ids
    session.updated_at = current_time()
    return session.total_message_count if boundary == len(messages) else insert_at


def save_turn(
    session: Session,
    messages: list[dict[str, Any]],
    skip: int,
    *,
    turn_latency_ms: int | None = None,
    summary_checkpoint: SessionSummaryCheckpoint | None = None,
    input_persisted_early: bool = False,
    store_images: bool = True,
    now_fn: Callable[[], datetime] | None = None,
) -> None:
    if summary_checkpoint is not None and summary_checkpoint.recovered_batch is not None:
        summary_checkpoint = None
    boundary = append_turn_rows(
        session,
        messages,
        skip,
        boundary=summary_checkpoint.transcript_boundary if summary_checkpoint else None,
        input_persisted_early=input_persisted_early,
        turn_latency_ms=turn_latency_ms,
        store_images=store_images,
        now_fn=now_fn,
    )
    if summary_checkpoint is not None and boundary is not None:
        session.commit_summary_checkpoint(summary_checkpoint.summary, insert_at=boundary)


def _public_turn_message_text(content: object) -> str:
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for raw_block in cast(list[object], content):
        if not isinstance(raw_block, dict):
            continue
        block = cast(dict[str, object], raw_block)
        meta = block.get("_meta")
        if isinstance(meta, dict) and cast(dict[str, object], meta).get("image_source"):
            continue
        text = block.get("text")
        if block.get("type") == "text" and isinstance(text, str) and text.strip():
            parts.append(text.strip())
    return "\n".join(parts).strip()


def extract_public_turn_messages(
    session: Session,
    start_index: int,
) -> tuple[PublicTurnMessage, ...]:
    local_start = max(0, start_index - session.message_offset)
    items: list[PublicTurnMessage] = []
    for index, raw in enumerate(
        session.messages[local_start:],
        start=session.message_offset + local_start,
    ):
        role = raw.get("role")
        if (
            role not in {"user", "assistant"}
            or raw.get("_command")
            or is_hidden_history_message(raw)
            or raw.get("_recovery_interrupted")
            or raw.get("_channel_delivery")
        ):
            continue
        public = public_history_message(raw)
        text = _public_turn_message_text(public.get("content"))
        if not text:
            continue
        raw_timestamp = public.get("timestamp")
        raw_input_id = public.get("input_id")
        items.append({
            "message_index": index,
            "role": cast("Literal['user', 'assistant']", role),
            "content": text,
            "timestamp": raw_timestamp if isinstance(raw_timestamp, str) else None,
            "input_id": raw_input_id if isinstance(raw_input_id, str) and raw_input_id else None,
        })
    return tuple(items)


def is_historical_summary(
    summary: SessionSummaryCheckpoint | None,
    initial_message_count: int,
) -> bool:
    return summary is not None and (
        summary.recovered_batch is not None
        or summary.transcript_boundary < initial_message_count - 1
    )


def build_runtime_checkpoint_payload(
    session_key: str,
    policy: SessionPolicy,
    payload: Mapping[str, Any],
    *,
    preceding_messages: list[dict[str, Any]],
    initial_message_count: int,
    input_persisted_early: bool,
    summary: SessionSummaryCheckpoint | None,
    historical: bool,
    has_provider_state: bool,
    now_fn: Callable[[], datetime] | None = None,
) -> dict[str, Any]:
    public_payload: dict[str, Any] = dict(payload)
    if historical:
        public_payload.pop("summary_checkpoint", None)
    preceding = Session(key=session_key, policy=policy)
    offset = append_turn_rows(
        preceding,
        preceding_messages,
        skip=0,
        boundary=(
            summary.transcript_boundary - initial_message_count
            if summary is not None and not historical
            else None
        ),
        input_persisted_early=input_persisted_early,
        now_fn=now_fn,
    )
    if summary is not None and not historical:
        if offset is None:
            raise ValueError("summary boundary outside checkpoint prefix")
        public_payload["summary_checkpoint"] = {
            "text": summary.summary,
            "preceding_offset": offset,
        }
    public_payload["preceding_messages"] = preceding.messages
    public_payload["consumed_followup_ids"] = sorted(preceding.consumed_followup_ids)
    public_payload.pop("provider_state", None)
    if has_provider_state:
        public_payload[PROVIDER_STATE_CHECKPOINT_VERSION_KEY] = (
            PROVIDER_STATE_CHECKPOINT_VERSION
        )
    return public_payload
