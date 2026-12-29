from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from typing import Any, Literal, NotRequired, TypedDict

from nanobot.bus.events import OutboundMessage
from nanobot.command_copy import command_text
from nanobot.events import AgentEvent
from nanobot.events import ContextCompactionEvent as ContextCompactionEvent
from nanobot.events import RecoveryStateEvent as RecoveryStateEvent
from nanobot.events import RetryStatusEvent as RetryStatusEvent
from nanobot.events import RetryWaitEvent as RetryWaitEvent
from nanobot.providers.base import LLMUsage


@dataclass(frozen=True)
class ProgressEvent(AgentEvent):
    content: str = ""
    tool_hint: bool = False
    reasoning: bool = False
    reasoning_delta: bool = False
    reasoning_end: bool = False
    stream_id: str | None = None
    tool_events: list[dict[str, Any]] | None = None
    file_edit_events: list[dict[str, Any]] | None = None


@dataclass(frozen=True)
class FileEditEvent(ProgressEvent):
    pass


@dataclass(frozen=True)
class StreamDeltaEvent(AgentEvent):
    content: str = ""
    stream_id: str | None = None
    model_request_id: str | None = field(default=None, kw_only=True)


@dataclass(frozen=True)
class StreamEndEvent(AgentEvent):
    content: str = ""
    stream_id: str | None = None
    resuming: bool = False
    merge_next: bool = False
    model_request_id: str | None = field(default=None, kw_only=True)


@dataclass(frozen=True)
class StreamedResponseEvent(AgentEvent):
    pass


@dataclass(frozen=True)
class SideChannelReplyEvent(AgentEvent):
    notification_id: str | None = None


class CommandLine(TypedDict):
    key: str
    values: dict[str, str | int | float]
    prefix: NotRequired[str]


class LiteralLine(TypedDict):
    text: str


class CreatedTrigger(TypedDict):
    id: str
    name: str
    command: str


CommandPart = CommandLine | LiteralLine
CommandOutcome = Literal["stopped", "session_reset"]


@dataclass(frozen=True, kw_only=True)
class CommandResultEvent(SideChannelReplyEvent):
    command: str
    parts: tuple[CommandPart, ...]
    outcome: CommandOutcome | None = None
    switched_preset: str | None = None
    created_trigger: CreatedTrigger | None = None


@dataclass(frozen=True)
class TurnFailureNotice(AgentEvent):
    failure_kind: Literal["model", "tool", "internal"]
    failure_error_kind: str | None = None


@dataclass(frozen=True)
class TurnEndEvent(AgentEvent):
    latency_ms: int | None = None
    goal_state: dict[str, Any] | None = None
    usage: LLMUsage | None = None
    round_usages: tuple[LLMUsage, ...] = ()
    context_window_tokens: int | None = None
    outcome: str = "completed"
    failure_kind: str | None = None
    failure_error_kind: str | None = None
    failure_attempts: int | None = None
    failure_message: str | None = None


@dataclass(frozen=True)
class GoalStatusEvent(AgentEvent):
    status: str
    started_at: float | None = None


@dataclass(frozen=True)
class GoalStateSyncEvent(AgentEvent):
    goal_state: dict[str, Any]


@dataclass(frozen=True)
class SessionUpdatedEvent(AgentEvent):
    scope: str | None = None


@dataclass(frozen=True)
class UserInputEvent(AgentEvent):
    content: str
    created_at_ms: int
    input_id: str
    provenance: dict[str, Any]


@dataclass(frozen=True)
class RuntimeModelUpdatedEvent(AgentEvent):
    model: str | None
    model_preset: str | None = None


@dataclass(frozen=True)
class TurnModelUpdatedEvent(AgentEvent):
    model: str
    model_preset: str | None = None
    context_window_tokens: int | None = None
    fallback: bool = False
    reauth_provider: str | None = None


def outbound_message_for_event(
    *,
    channel: str,
    chat_id: str,
    event: AgentEvent,
    content: str | None = None,
    metadata: Mapping[str, Any] | None = None,
) -> OutboundMessage:
    return OutboundMessage(
        channel=channel,
        chat_id=chat_id,
        content=_event_content(event, (metadata or {}).get("locale")) if content is None else content,
        event=event,
        metadata=dict(metadata or {}),
    )


def replace_outbound_event(
    msg: OutboundMessage,
    event: AgentEvent,
    *,
    content: str | None = None,
) -> OutboundMessage:
    return replace(
        msg,
        content=_event_content(event, msg.metadata.get("locale")) if content is None else content,
        event=event,
    )


def _event_content(event: AgentEvent, locale: object) -> str:
    if isinstance(
        event,
        ProgressEvent | RetryWaitEvent | StreamDeltaEvent | StreamEndEvent | UserInputEvent,
    ):
        return event.content
    if isinstance(event, ContextCompactionEvent):
        return command_text(f"compact.{event.phase}", locale)
    return ""
