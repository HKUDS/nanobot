from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Iterable, Mapping
from datetime import datetime
from typing import Any, Protocol, TypedDict, cast
from uuid import uuid4

from loguru import logger

from nanobot.bus.events import InboundMessage
from nanobot.session.manager import Session
from nanobot.session.message_metadata import persisted_message
from nanobot.session.session_messages import session_message_envelope, session_message_input

RUNTIME_CHECKPOINT_KEY = "runtime_checkpoint"
PENDING_USER_TURN_KEY = "pending_user_turn"
REQUEST_ORIGIN_METADATA_KEY = "request_origin"
RECOVERY_METADATA_KEY = "webui_recovery"
RECOVERY_INBOUND_METADATA_KEY = "_webui_recovery_id"
PENDING_FOLLOWUPS_KEY = "pending_user_followups"
PENDING_FOLLOWUP_ID_KEY = "_recovery_followup_id"
PROVIDER_STATE_CHECKPOINT_VERSION_KEY = "provider_state_checkpoint_version"
PROVIDER_STATE_CHECKPOINT_VERSION = "v1"

_RECOVERY_STATUSES = frozenset({"resuming", "awaiting_user", "recovered", "failed"})
UNCERTAIN_TOOL_PHASES = frozenset({"awaiting_tools"})
KNOWN_CHECKPOINT_PHASES = frozenset(
    {"model_input", "final_response", "tools_completed", "awaiting_tools", "error"}
)


class RequestOrigin(TypedDict):
    message_id: str | None
    turn_id: str


def request_origin_from_metadata(metadata: Mapping[str, Any]) -> RequestOrigin | None:
    """Read the request identity carried by continuation or recovery metadata."""
    value = metadata.get(REQUEST_ORIGIN_METADATA_KEY)
    if not isinstance(value, dict):
        return None
    origin = cast(dict[str, object], value)
    message_id = origin.get("message_id")
    turn_id = origin.get("turn_id")
    if message_id is not None and not isinstance(message_id, str):
        return None
    if not isinstance(turn_id, str) or not turn_id:
        return None
    return {"message_id": message_id, "turn_id": turn_id}


class RecoveryAdmission(Protocol):
    """Own recovery eligibility before queue injection and worker dispatch.

    Messages carry their effective session key and may come from any channel.
    Implementations must tolerate repeated admission. Admission may cancel an
    active worker, so callers must re-read queue ownership afterwards.
    """

    async def admit(self, message: InboundMessage) -> bool: ...

    def register_recovery_task(self, session_key: str, task: asyncio.Task[Any]) -> None: ...

    def unregister_recovery_task(self, session_key: str, task: asyncio.Task[Any]) -> None: ...


def record_pending_followup(session: Session, message: InboundMessage) -> str | None:
    """Durably journal a WebUI follow-up before injecting it into a live turn."""
    if message.channel != "websocket" and session_message_input(message) is None:
        return None
    try:
        metadata_value: object = json.loads(json.dumps(message.metadata))
    except (TypeError, ValueError):
        logger.warning("Skipping non-serializable WebUI follow-up for recovery")
        return None
    if not isinstance(metadata_value, dict):
        return None
    metadata = cast(dict[str, Any], metadata_value)
    existing_id = metadata.pop(PENDING_FOLLOWUP_ID_KEY, None)
    followup_id = (
        existing_id
        if isinstance(existing_id, str) and existing_id
        else uuid4().hex
    )
    records = _pending_followup_records(session)
    if any(record.get("id") == followup_id for record in records):
        return followup_id
    records.append(
        {
            "id": followup_id,
            "sender_id": message.sender_id,
            "chat_id": message.chat_id,
            "content": message.content,
            "timestamp": message.timestamp.isoformat(),
            "media": list(message.media or []),
            "metadata": metadata,
        }
    )
    # This journal is the recovery source of truth, not a mirror of the
    # bounded in-memory injection queue.  A queued turn can receive more
    # follow-ups than the live queue accepts; dropping older journal entries
    # would make those acknowledged user messages unrecoverable after a
    # gateway restart.  Entries are removed only once their user rows are
    # committed by ``acknowledge_pending_followups``.
    session.metadata[PENDING_FOLLOWUPS_KEY] = records
    session.updated_at = datetime.now()
    return followup_id


def pending_followups(session: Session) -> list[InboundMessage]:
    """Decode still-unacknowledged follow-ups from durable session metadata."""
    messages: list[InboundMessage] = []
    for record in _pending_followup_records(session):
        followup_id = cast(object, record.get("id"))
        sender_id = cast(object, record.get("sender_id"))
        chat_id = cast(object, record.get("chat_id"))
        content = cast(object, record.get("content"))
        metadata_value = cast(object, record.get("metadata"))
        if (
            not isinstance(followup_id, str)
            or not followup_id
            or not isinstance(sender_id, str)
            or not sender_id
            or not isinstance(chat_id, str)
        ):
            continue
        if not isinstance(content, str) or not isinstance(metadata_value, dict):
            continue
        metadata = cast(dict[str, Any], metadata_value)
        envelope = session_message_envelope(metadata)
        is_session_input = envelope is not None and envelope["target_session_key"] == session.key
        if not is_session_input and not chat_id:
            continue
        media_value = cast(object, record.get("media"))
        media = (
            [item for item in cast(list[object], media_value) if isinstance(item, str)]
            if isinstance(media_value, list)
            else []
        )
        timestamp = record.get("timestamp")
        # Older journals did not retain admission time; retain their existing recovery policy.
        received_at = datetime.fromisoformat(timestamp) if isinstance(timestamp, str) else datetime.now()
        if is_session_input:
            messages.append(
                InboundMessage.for_session(
                    session_key=session.key,
                    content=content,
                    input_kind="session_message",
                    sender_id=sender_id,
                    timestamp=received_at,
                    media=media,
                    metadata={**metadata, PENDING_FOLLOWUP_ID_KEY: followup_id},
                    require_existing_session=True,
                    input_role="user",
                )
            )
        else:
            messages.append(
                InboundMessage(
                    channel="websocket",
                    sender_id=sender_id,
                    chat_id=chat_id,
                    content=content,
                    timestamp=received_at,
                    media=media,
                    metadata={**metadata, PENDING_FOLLOWUP_ID_KEY: followup_id},
                    session_key_override=session.key,
                    require_existing_session=True,
                )
            )
    return messages


def acknowledge_pending_followups(session: Session, followup_ids: Iterable[str]) -> None:
    """Remove journal entries whose user rows were committed to history."""
    acknowledged = set(followup_ids)
    if not acknowledged:
        return
    records = [record for record in _pending_followup_records(session) if record.get("id") not in acknowledged]
    if records:
        session.metadata[PENDING_FOLLOWUPS_KEY] = records
    else:
        session.metadata.pop(PENDING_FOLLOWUPS_KEY, None)


def _pending_followup_records(session: Session) -> list[dict[str, Any]]:
    raw = cast(object, session.metadata.get(PENDING_FOLLOWUPS_KEY))
    if not isinstance(raw, list):
        return []
    values = cast(list[object], raw)
    return [cast(dict[str, Any], value) for value in values if isinstance(value, dict)]


def _checkpoint_message_key(message: Mapping[str, Any]) -> tuple[Any, ...]:
    return (
        message.get("role"),
        message.get("content"),
        message.get("tool_call_id"),
        message.get("name"),
        message.get("tool_calls"),
        message.get("reasoning_content"),
        message.get("thinking_blocks"),
    )


def _checkpoint_tool_call_ids(
    value: object,
    *,
    result_rows: bool = False,
) -> list[str] | None:
    if not isinstance(value, list):
        return None
    ids: list[str] = []
    for raw in cast(list[object], value):
        if not isinstance(raw, dict):
            return None
        row = cast(dict[str, Any], raw)
        id_key = "tool_call_id" if result_rows else "id"
        call_id = cast(object, row.get(id_key))
        if not isinstance(call_id, str) or not call_id:
            return None
        if result_rows:
            if row.get("role") != "tool":
                return None
        else:
            function_value = cast(object, row.get("function"))
            if not isinstance(function_value, dict):
                return None
            function = cast(dict[str, Any], function_value)
            name = cast(object, function.get("name"))
            if not isinstance(name, str) or not name:
                return None
        ids.append(call_id)
    return ids if len(ids) == len(set(ids)) else None


def _checkpoint_prefix_is_complete(value: object) -> bool:
    if not isinstance(value, list):
        return False
    pending: set[str] = set()
    for value_row in cast(list[object], value):
        if not isinstance(value_row, dict):
            return False
        row = cast(dict[str, Any], value_row)
        role = row.get("role")
        if role == "tool":
            call_id = row.get("tool_call_id")
            if not isinstance(call_id, str) or call_id not in pending:
                return False
            pending.remove(call_id)
        elif role in ("user", "assistant"):
            if pending:
                return False
            if role == "assistant" and row.get("tool_calls") is not None:
                ids = _checkpoint_tool_call_ids(row["tool_calls"])
                if ids is None:
                    return False
                pending.update(ids)
        else:
            return False
    return not pending


def _portable_summary(checkpoint: Mapping[str, Any]) -> tuple[str, int] | None:
    value: object = checkpoint.get("summary_checkpoint")
    preceding: object = checkpoint.get("preceding_messages")
    if not isinstance(value, dict) or not isinstance(preceding, list):
        return None
    data = cast(dict[str, object], value)
    rows = cast(list[object], preceding)
    text, offset = data.get("text"), data.get("preceding_offset")
    if (
        not isinstance(text, str) or not text.strip()
        or type(offset) is not int or not -1 <= offset <= len(rows)
        or not _checkpoint_prefix_is_complete(rows[:max(0, offset)])
    ):
        return None
    return text, offset


def runtime_checkpoint_is_well_formed(checkpoint: Mapping[str, Any]) -> bool:
    """Return whether a checkpoint is safe to offer for continuation.

    Restoration stays tolerant so Dismiss can always clear corrupt state.
    Continue is stricter: silently dropping a malformed tool result could make
    the model repeat an external side effect.
    """
    if not _checkpoint_prefix_is_complete(checkpoint.get("preceding_messages", [])):
        return False
    if "summary_checkpoint" in checkpoint and _portable_summary(checkpoint) is None:
        return False
    if checkpoint.get("phase") == "model_input":
        return (
            checkpoint.get(PROVIDER_STATE_CHECKPOINT_VERSION_KEY)
            == PROVIDER_STATE_CHECKPOINT_VERSION
            and checkpoint.get("assistant_message") is None
            and checkpoint.get("completed_tool_results") == []
            and checkpoint.get("pending_tool_calls") == []
        )
    assistant_value = cast(object, checkpoint.get("assistant_message"))
    if not isinstance(assistant_value, dict):
        return False
    assistant = cast(dict[str, Any], assistant_value)
    if assistant.get("role") != "assistant":
        return False

    completed_ids = _checkpoint_tool_call_ids(
        cast(object, checkpoint.get("completed_tool_results")),
        result_rows=True,
    )
    pending_ids = _checkpoint_tool_call_ids(
        cast(object, checkpoint.get("pending_tool_calls")),
    )
    if completed_ids is None or pending_ids is None:
        return False
    assistant_calls_value = cast(object, assistant.get("tool_calls"))
    assistant_call_ids = (
        []
        if assistant_calls_value is None
        else _checkpoint_tool_call_ids(assistant_calls_value)
    )
    if assistant_call_ids is None:
        return False

    phase = checkpoint.get("phase")
    if phase == "final_response":
        content = cast(object, assistant.get("content"))
        return (
            isinstance(content, str)
            and bool(content.strip())
            and not assistant_call_ids
            and not completed_ids
            and not pending_ids
        )
    if phase == "awaiting_tools":
        return (
            bool(assistant_call_ids)
            and not completed_ids
            and len(assistant_call_ids) == len(pending_ids)
            and set(assistant_call_ids) == set(pending_ids)
        )
    if phase == "tools_completed":
        return (
            bool(assistant_call_ids)
            and not pending_ids
            and len(assistant_call_ids) == len(completed_ids)
            and set(assistant_call_ids) == set(completed_ids)
        )
    # Error checkpoints have no current producer contract. Treat legacy or
    # future instances as review-only until their exact persisted shape is
    # specified; guessing here could make a partial side effect repeat.
    return False


def restore_runtime_checkpoint(session: Session) -> bool:
    """Materialize the durable checkpoint exactly once and clear it.

    Pending tool calls become explicit interrupted tool results.  They are
    never executed here. Provider-native state is retained only for checkpoint
    shapes known to be synchronized with persisted history.
    """
    checkpoint = cast(object, session.metadata.get(RUNTIME_CHECKPOINT_KEY))
    if not isinstance(checkpoint, dict):
        return False
    data = cast(dict[str, Any], checkpoint)
    assistant = cast(object, data.get("assistant_message"))
    completed_value = cast(object, data.get("completed_tool_results"))
    pending_value = cast(object, data.get("pending_tool_calls"))
    completed = cast(list[object], completed_value) if isinstance(completed_value, list) else []
    pending = cast(list[object], pending_value) if isinstance(pending_value, list) else []

    preceding = data.get("preceding_messages", [])
    restored = (
        [dict(cast(dict[str, Any], row)) for row in cast(list[object], preceding) if isinstance(row, dict)]
        if isinstance(preceding, list) else []
    )
    if isinstance(assistant, dict):
        assistant_row = cast(dict[str, Any], assistant)
    else:
        assistant_row = {}
    if assistant_row.get("role") == "assistant":
        row = dict(assistant_row)
        row.setdefault("timestamp", datetime.now().isoformat())
        restored.append(row)
    for value in completed:
        if not isinstance(value, dict):
            continue
        tool_result = cast(dict[str, Any], value)
        if tool_result.get("role") != "tool":
            continue
        row = dict(tool_result)
        row.setdefault("timestamp", datetime.now().isoformat())
        restored.append(row)
    for value in pending:
        if not isinstance(value, dict):
            continue
        tool_call = cast(dict[str, Any], value)
        tool_call_id = tool_call.get("id")
        function_value = cast(object, tool_call.get("function"))
        if not isinstance(tool_call_id, str) or not tool_call_id:
            continue
        function = (
            cast(dict[str, Any], function_value)
            if isinstance(function_value, dict)
            else {}
        )
        name = function.get("name")
        restored.append(
            {
                "role": "tool",
                "tool_call_id": tool_call_id,
                "name": name if isinstance(name, str) and name else "tool",
                "content": "Error: Task interrupted; this tool's outcome is unknown. Check its effects before retrying.",
                "timestamp": datetime.now().isoformat(),
                "_recovery_interrupted": True,
            }
        )

    restored = [persisted_message(message) for message in restored]
    overlap = 0
    # Cumulative checkpoints contain only the delta after accepted input. The
    # owner commits it and clears the checkpoint in one transaction, so none of
    # it is already in history. Equal text can belong to distinct user inputs.
    # Only legacy single-batch checkpoints may overlap a materialized tail.
    if "preceding_messages" not in data:
        for size in range(min(len(session.messages), len(restored)), 0, -1):
            if all(
                _checkpoint_message_key(left) == _checkpoint_message_key(right)
                for left, right in zip(session.messages[-size:], restored[:size])
            ):
                overlap = size
                break
    baseline_length = len(session.messages)
    session.messages.extend(restored[overlap:])
    if (summary := _portable_summary(data)) is not None:
        text, offset = summary
        # A -1 offset keeps the already-persisted triggering input in the tail.
        # Otherwise the boundary follows this many projected, in-turn rows.
        session.commit_summary_checkpoint(text, insert_at=session.message_offset + max(0, baseline_length + offset))
    followup_ids = data.get("consumed_followup_ids", [])
    if isinstance(followup_ids, list) and followup_ids:
        session.consumed_followup_ids |= {
            value for value in cast(list[object], followup_ids) if isinstance(value, str)
        }

    assistant_data = cast(dict[str, Any], assistant) if isinstance(assistant, dict) else None
    synchronized = (
        data.get(PROVIDER_STATE_CHECKPOINT_VERSION_KEY)
        == PROVIDER_STATE_CHECKPOINT_VERSION
    )
    phase = data.get("phase")
    exact_final = (
        phase == "final_response"
        and assistant_data is not None
        and assistant_data.get("role") == "assistant"
        and not data.get("completed_tool_results")
        and not data.get("pending_tool_calls")
    )
    exact_tools = (
        phase == "tools_completed"
        and assistant_data is not None
        and assistant_data.get("role") == "assistant"
        and not data.get("pending_tool_calls")
    )
    exact_input = phase == "model_input" and runtime_checkpoint_is_well_formed(data)
    if not (synchronized and (exact_input or exact_final or exact_tools)):
        session.provider_state = None

    session.metadata.pop(PENDING_USER_TURN_KEY, None)
    session.metadata.pop(RUNTIME_CHECKPOINT_KEY, None)
    session.updated_at = datetime.now()
    return True


def discard_runtime_checkpoint(session: Session) -> bool:
    """Drop checkpoint state that cannot be projected into valid history."""
    if RUNTIME_CHECKPOINT_KEY not in session.metadata:
        return False
    session.metadata.pop(RUNTIME_CHECKPOINT_KEY, None)
    session.provider_state = None
    session.updated_at = datetime.now()
    return True


def restore_pending_interruption(session: Session, *, superseded: bool = False) -> bool:
    """Close a persisted user-only turn without pretending it was answered."""
    if not session.metadata.get(PENDING_USER_TURN_KEY):
        return False
    if session.messages and session.messages[-1].get("role") == "user":
        content = (
            "Task recovery was superseded by a newer message."
            if superseded
            else "Error: Task interrupted before a response was generated."
        )
        session.messages.append(
            {
                "role": "assistant",
                "content": content,
                "timestamp": datetime.now().isoformat(),
                "_recovery_interrupted": True,
            }
        )
        session.provider_state = None
        session.updated_at = datetime.now()
    session.metadata.pop(PENDING_USER_TURN_KEY, None)
    return True


def append_superseded_interruption(session: Session) -> None:
    """Close a superseded partial turn whose last durable row is not the user message."""
    if session.messages and session.messages[-1].get("_recovery_interrupted") is True:
        return
    session.messages.append(
        {
            "role": "assistant",
            "content": "Task recovery was superseded by a newer message.",
            "timestamp": datetime.now().isoformat(),
            "_recovery_interrupted": True,
        }
    )
    session.provider_state = None
    session.updated_at = datetime.now()


_RECOVERY_FAILURE_KINDS = frozenset({
    "authentication", "billing", "connection", "timeout", "rate_limit", "server", "unknown",
    "unsupported_image", "image_request_rejected", "empty_final_response", "empty_final_response_length",
})
_RECOVERY_DETAIL_MAX_CHARS = 240
_SENSITIVE_RECOVERY_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]+"), r"\1[redacted]"),
    (re.compile(r"(?i)\b(authorization\s*[:=]\s*)(?:basic|bearer|token)\s+[^\s,;\"']+"), r"\1[redacted]"),
    (re.compile(r"(?i)([?&](?:api_?key|key|token|access_token|secret|password|auth)=)[^&\s\"']+"), r"\1[redacted]"),
    (re.compile(r"(?i)\b(api[_-]?key|secret|token|password)\s*[:=]\s*['\"]?[^\s,'\";]{6,}['\"]?"), r"\1=[redacted]"),
    (re.compile(r"\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]+)\b"), "[redacted]"),
    (re.compile(r"(https?://)[^/\s:@]+:[^/\s@]+@"), r"\1[redacted]@"),
)


def public_recovery_failure_kind(value: object) -> str | None:
    """Failure categories shared by live recovery events and attach snapshots."""
    if isinstance(value, str) and value in _RECOVERY_FAILURE_KINDS:
        return value
    return None


def sanitize_recovery_failure_provider(value: object) -> str | None:
    """Return a bounded, printable provider identifier for recovery diagnostics."""
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.split()).strip()
    if not cleaned:
        return None
    return cleaned[:80]


def sanitize_recovery_failure_model(value: object) -> str | None:
    """Return a bounded, printable model identifier for recovery diagnostics."""
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.split()).strip()
    if not cleaned:
        return None
    return cleaned[:160]


def sanitize_recovery_failure_detail(value: object) -> str | None:
    """Return a single-line, secret-redacted error summary safe for WebUI display."""
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.split()).strip()
    if not cleaned or cleaned in _RECOVERY_FAILURE_KINDS:
        return None
    for pattern, replacement in _SENSITIVE_RECOVERY_PATTERNS:
        cleaned = pattern.sub(replacement, cleaned)
    if len(cleaned) > _RECOVERY_DETAIL_MAX_CHARS:
        cleaned = cleaned[: _RECOVERY_DETAIL_MAX_CHARS - 1].rstrip() + "…"
    return cleaned or None


def recovery_state_from_metadata(metadata: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Return a sanitized recovery state suitable for the WebSocket wire."""
    value = metadata.get(RECOVERY_METADATA_KEY) if metadata else None
    if not isinstance(value, dict):
        return None
    state = cast(dict[str, Any], value)
    status = state.get("status")
    recovery_id = state.get("recovery_id")
    if status not in _RECOVERY_STATUSES or not isinstance(recovery_id, str):
        return None
    payload: dict[str, Any] = {"status": status, "recovery_id": recovery_id}
    reason = state.get("reason")
    if isinstance(reason, str) and reason:
        payload["reason"] = reason
    attempts = state.get("attempts")
    if isinstance(attempts, int) and attempts >= 0:
        payload["attempts"] = attempts
    can_continue = state.get("can_continue")
    if isinstance(can_continue, bool):
        payload["can_continue"] = can_continue
    if (failure_error_kind := public_recovery_failure_kind(state.get("failure_error_kind"))) is not None:
        payload["failure_error_kind"] = failure_error_kind
    if (failure_provider := sanitize_recovery_failure_provider(state.get("failure_provider"))) is not None:
        payload["failure_provider"] = failure_provider
    if (failure_model := sanitize_recovery_failure_model(state.get("failure_model"))) is not None:
        payload["failure_model"] = failure_model
    if (failure_detail := sanitize_recovery_failure_detail(state.get("failure_detail"))) is not None:
        payload["failure_detail"] = failure_detail
    if state.get("reply_preserved") is True:
        payload["reply_preserved"] = True
    return payload
