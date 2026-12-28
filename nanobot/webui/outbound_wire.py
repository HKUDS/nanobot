from __future__ import annotations

import json
import re
import time
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypeAlias, TypedDict, cast

from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
    RecoveryStateEvent,
    RetryStatusEvent,
    TurnEndEvent,
)
from nanobot.context_graph import ContextGraph, ContextGraphParts, ContextSnapshot
from nanobot.events import AgentEvent, CompactionReason, ModelRequestEvent
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY

_JSONValue: TypeAlias = (
    str | int | float | bool | None | list["_JSONValue"] | dict[str, "_JSONValue"]
)
ToolEventWirePayload: TypeAlias = dict[str, _JSONValue]

_TOOL_EVENT_BINARY_OMISSION = "[binary content omitted from WebUI]"


@dataclass(frozen=True)
class ToolActivityEvent(AgentEvent):
    tool_events: list[ToolEventWirePayload]


_PYTHON_COMMAND = re.compile(
    r"""^(?:uv\s+run\s+)?(?:(?:"[^"]*[/\\]|'[^']*[/\\]|\S*[/\\])|["'])?"""
    r"""(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?["']?(?:\s|$)""", re.IGNORECASE,
)


def _tool_arguments(value: object) -> Mapping[str, object]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (ValueError, RecursionError):
            return {}
    return cast(Mapping[str, object], value) if isinstance(value, dict) else {}


def project_tool_activity(events: list[dict[str, Any]]) -> list[ToolEventWirePayload]:
    """Allow only lifecycle and tool identity through when hints or progress are off."""
    tools: list[ToolEventWirePayload] = []
    for event in events:
        call = _tool_arguments(event.get("function")) or event
        phase, name = event.get("phase"), call.get("name")
        if phase not in ("start", "end", "error") or not isinstance(name, str) or not name:
            continue
        call_id = event.get("call_id")
        key = call_id if isinstance(call_id, str) and call_id else name
        args = _tool_arguments(call.get("arguments"))
        if name == "call_tool":
            nested = args.get("name")
            if isinstance(nested, str) and re.fullmatch(r"[\w.-]{1,128}", nested):
                name, args = nested, _tool_arguments(args.get("arguments"))
        if name in ("exec", "exec_session"):
            command = args.get("command") or args.get("cmd")
            if isinstance(command, list) and command:
                command = cast(list[object], command)[0]
            if isinstance(command, str) and _PYTHON_COMMAND.match(command.strip()):
                name = "python"
        tools.append({"phase": phase, "name": name, "call_id": key})
    return tools


def _is_base64_data_url(value: str) -> bool:
    candidate = value.lstrip()
    return candidate[:5].casefold() == "data:" and ";base64," in candidate[:256].casefold()


def _project_tool_event_value(value: object) -> _JSONValue:
    if value is None or isinstance(value, bool | int | float):
        return value
    if isinstance(value, str):
        if _is_base64_data_url(value):
            return _TOOL_EVENT_BINARY_OMISSION
        return value
    if isinstance(value, dict):
        data = cast(dict[object, object], value)
        return {
            str(key): _project_tool_event_value(item)
            for key, item in data.items()
        }
    if isinstance(value, list):
        return [_project_tool_event_value(item) for item in cast(list[object], value)]
    if isinstance(value, tuple):
        return [_project_tool_event_value(item) for item in cast(tuple[object, ...], value)]
    return str(value)


def project_tool_events(events: list[dict[str, Any]]) -> list[ToolEventWirePayload]:
    projected_events: list[ToolEventWirePayload] = []
    for event in events:
        projected = _project_tool_event_value(cast(object, event))
        if not isinstance(projected, dict):
            continue
        projected_events.append(projected)
    return projected_events


class _ChatWirePayload(TypedDict):
    chat_id: str
    turn_id: NotRequired[str]


class RecoveryStateWirePayload(_ChatWirePayload):
    event: Literal["recovery_state"]
    status: str
    recovery_id: str
    attempts: int
    reason: NotRequired[str]
    can_continue: NotRequired[bool]
    failure_error_kind: NotRequired[str]
    failure_provider: NotRequired[str]
    failure_model: NotRequired[str]
    failure_detail: NotRequired[str]
    reply_preserved: NotRequired[bool]


class RetryStatusWirePayload(_ChatWirePayload):
    event: Literal["retry_status"]
    state: str
    attempt: int
    max_attempts: NotRequired[int]
    error_kind: str
    retry_after_s: NotRequired[float]


class TurnFailureNoticeWirePayload(_ChatWirePayload):
    event: Literal["turn_failure_notice"]
    failure_kind: Literal["model", "tool", "internal"]
    failure_error_kind: NotRequired[str]


class TurnEndWirePayload(_ChatWirePayload):
    event: Literal["turn_end"]
    latency_ms: NotRequired[int]
    goal_state: NotRequired[dict[str, Any]]
    usage: NotRequired[dict[str, int]]
    round_usages: NotRequired[list[dict[str, int]]]
    context_window_tokens: NotRequired[int]
    outcome: NotRequired[str]
    failure_kind: NotRequired[str]
    failure_error_kind: NotRequired[str]
    failure_attempts: NotRequired[int]
    failure_message: NotRequired[str]


class ModelRequestWirePayload(_ChatWirePayload):
    request_usage: dict[str, int] | None
    context_graph: NotRequired[ContextGraph]
    event: Literal["model_request"]
    request_id: str
    run_id: str
    sequence: int
    phase: Literal["started", "completed", "failed", "cancelled"]
    usage: NotRequired[dict[str, int]]
    round_usages: NotRequired[list[dict[str, int]]]
    context_window_tokens: NotRequired[int]
    response_input_ids: NotRequired[list[str]]


class ContextCompactionWirePayload(_ChatWirePayload):
    context_graph: NotRequired[ContextGraph]
    context_snapshot: NotRequired[ContextSnapshot]
    event: Literal["context_compaction"]
    compaction_id: str
    phase: Literal["started", "succeeded", "failed", "cancelled"]
    reason: NotRequired[CompactionReason]


class MessageWirePayload(_ChatWirePayload):
    event: Literal["message"]
    text: str
    side_channel: NotRequired[Literal[True]]
    command_result: NotRequired[dict[str, object]]
    render_as: NotRequired[Literal["text"]]
    media: NotRequired[list[str]]
    media_urls: NotRequired[list[dict[str, str]]]
    reply_to: NotRequired[str]
    latency_ms: NotRequired[int]
    tool_events: NotRequired[list[ToolEventWirePayload]]
    kind: NotRequired[Literal["tool_hint", "progress"]]


class StreamWirePayload(_ChatWirePayload):
    event: Literal["delta", "stream_end", "reasoning_delta", "reasoning_end"]
    text: NotRequired[str]
    stream_id: NotRequired[str]
    text_from_seq: NotRequired[int]
    resuming: NotRequired[bool]
    merge_next: NotRequired[bool]


class FileEditWirePayload(_ChatWirePayload):
    event: Literal["file_edit"]
    edits: list[dict[str, Any]]


class GoalStateWirePayload(_ChatWirePayload):
    event: Literal["goal_state"]
    goal_state: dict[str, Any]


class GoalStatusWirePayload(_ChatWirePayload):
    event: Literal["goal_status"]
    status: str
    started_at: NotRequired[float]
    tool_events: NotRequired[list[ToolEventWirePayload]]


class SessionUpdatedWirePayload(_ChatWirePayload):
    event: Literal["session_updated"]
    scope: NotRequired[str]


class UserInputWirePayload(_ChatWirePayload):
    event: Literal["user_message"]
    text: str
    created_at_ms: int
    starts_turn: bool
    provenance: NotRequired[dict[str, Any]]
    input_id: NotRequired[str]


class PairingChangedWirePayload(TypedDict):
    event: Literal["pairing_changed"]


class RuntimeModelWirePayload(TypedDict):
    event: Literal["runtime_model_updated"]
    model_name: str
    model_preset: NotRequired[str]


class TurnModelWirePayload(_ChatWirePayload):
    event: Literal["turn_model_updated"]
    model_name: str
    model_preset: NotRequired[str]
    context_window_tokens: NotRequired[int]
    fallback: NotRequired[bool]
    reauth_provider: NotRequired[str]


WebUIWirePayload: TypeAlias = (
    ModelRequestWirePayload |
    RetryStatusWirePayload | ContextCompactionWirePayload | RecoveryStateWirePayload | TurnEndWirePayload
    | MessageWirePayload | StreamWirePayload | FileEditWirePayload
    | GoalStateWirePayload | GoalStatusWirePayload | SessionUpdatedWirePayload | UserInputWirePayload
    | PairingChangedWirePayload | RuntimeModelWirePayload | TurnModelWirePayload | TurnFailureNoticeWirePayload
)
WebUIWirePersistence: TypeAlias = Literal[
    "transient",
    "turn_activity",
    "turn_complete",
]


def encode_recovery_state(
    chat_id: str,
    event: RecoveryStateEvent,
) -> RecoveryStateWirePayload:
    payload: RecoveryStateWirePayload = {
        "event": "recovery_state",
        "chat_id": chat_id,
        "status": event.status,
        "recovery_id": event.recovery_id,
        "attempts": event.attempts,
    }
    if event.reason:
        payload["reason"] = event.reason
    if event.can_continue is not None:
        payload["can_continue"] = event.can_continue
    if event.failure_error_kind is not None:
        payload["failure_error_kind"] = event.failure_error_kind
    if event.failure_provider:
        payload["failure_provider"] = event.failure_provider
    if event.failure_model:
        payload["failure_model"] = event.failure_model
    if event.failure_detail:
        payload["failure_detail"] = event.failure_detail
    if event.reply_preserved is not None:
        payload["reply_preserved"] = event.reply_preserved
    return payload


def encode_context_compaction(
    chat_id: str,
    event: ContextCompactionEvent,
) -> ContextCompactionWirePayload:
    payload: ContextCompactionWirePayload = {
        "event": "context_compaction",
        "chat_id": chat_id,
        "compaction_id": event.compaction_id,
        "phase": event.phase,
    }
    if event.reason is not None:
        payload["reason"] = event.reason
    return payload


@dataclass(frozen=True)
class NotificationProjection:
    payload: WebUIWirePayload
    persistence: WebUIWirePersistence = "transient"
    deliver_offline: bool = False
    attach_turn_metadata: bool = False
    context_graph_parts: ContextGraphParts | None = None


def project_notification(
    chat_id: str, event: AgentEvent | None, metadata: Mapping[str, object] | None = None,
    *, context_graph: ContextGraph | None = None, context_snapshot: ContextSnapshot | None = None,
) -> NotificationProjection | None:
    if isinstance(event, ModelRequestEvent):
        payload: ModelRequestWirePayload = {
            "event": "model_request", "chat_id": chat_id,
            "request_id": event.request_id, "run_id": event.run_id,
            "sequence": event.sequence, "phase": event.phase,
            "request_usage": event.request_usage.to_turn_dict() if event.request_usage is not None else None,
        }
        if context_graph is not None:
            payload["context_graph"] = context_graph
        if event.phase == "started" and event.response_input_ids:
            payload["response_input_ids"] = list(event.response_input_ids)
        if event.usage is not None:
            payload["usage"] = event.usage.to_turn_dict()
        payload["round_usages"] = [usage.to_turn_dict() for usage in event.round_usages[-8:]]
        if event.context_window_tokens is not None:
            payload["context_window_tokens"] = event.context_window_tokens
        return NotificationProjection(
            payload, persistence="turn_activity", deliver_offline=True, attach_turn_metadata=True,
        )
    if isinstance(event, ContextCompactionEvent):
        compaction_payload = encode_context_compaction(chat_id, event)
        if context_graph is not None:
            compaction_payload["context_graph"] = context_graph
        if context_snapshot is not None:
            compaction_payload["context_snapshot"] = context_snapshot
        return NotificationProjection(
            compaction_payload,
            persistence="transient" if event.phase == "started" else "turn_activity",
            deliver_offline=True,
            attach_turn_metadata=True,
        )
    if isinstance(event, RetryStatusEvent):
        return NotificationProjection(encode_retry_status(chat_id, event, metadata))
    if isinstance(event, RecoveryStateEvent):
        return NotificationProjection(encode_recovery_state(chat_id, event))
    return None


def encode_retry_status(
    chat_id: str,
    event: RetryStatusEvent,
    metadata: Mapping[str, object] | None = None,
) -> RetryStatusWirePayload:
    payload: RetryStatusWirePayload = {
        "event": "retry_status",
        "chat_id": chat_id,
        "state": event.state,
        "attempt": event.attempt,
        "error_kind": event.error_kind,
    }
    turn_id = (metadata or {}).get(WEBUI_TURN_METADATA_KEY)
    if isinstance(turn_id, str) and turn_id:
        payload["turn_id"] = turn_id
    if event.max_attempts is not None:
        payload["max_attempts"] = event.max_attempts
    if event.next_retry_at is not None:
        payload["retry_after_s"] = max(0.0, event.next_retry_at - time.time())
    return payload
def encode_turn_end(
    chat_id: str,
    event: TurnEndEvent,
    metadata: Mapping[str, object] | None = None,
) -> TurnEndWirePayload:
    payload: TurnEndWirePayload = {
        "event": "turn_end",
        "chat_id": chat_id,
    }
    turn_id = (metadata or {}).get(WEBUI_TURN_METADATA_KEY)
    if isinstance(turn_id, str) and turn_id:
        payload["turn_id"] = turn_id
    if event.latency_ms is not None:
        payload["latency_ms"] = int(event.latency_ms)
    if event.goal_state is not None:
        payload["goal_state"] = event.goal_state
    if event.usage is not None:
        payload["usage"] = event.usage.to_turn_dict()
    if event.round_usages:
        payload["round_usages"] = [item.to_turn_dict() for item in event.round_usages]
    if event.context_window_tokens is not None:
        payload["context_window_tokens"] = int(event.context_window_tokens)
    if event.outcome != "completed":
        payload["outcome"] = event.outcome
    if event.failure_kind is not None:
        payload["failure_kind"] = event.failure_kind
    if event.failure_error_kind is not None:
        payload["failure_error_kind"] = event.failure_error_kind
    if event.failure_attempts is not None:
        payload["failure_attempts"] = int(event.failure_attempts)
    if event.failure_message is not None:
        payload["failure_message"] = event.failure_message
    return payload
