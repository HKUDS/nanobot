from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

from loguru import logger

from nanobot.llm_usage.types import LLMUsage


class AgentEvent:
    pass


@dataclass(frozen=True)
class ModelRequestEvent(AgentEvent):
    request_id: str
    run_id: str
    sequence: int
    phase: Literal["started", "completed", "failed", "cancelled"]
    usage: LLMUsage | None = None
    round_usages: tuple[LLMUsage, ...] = ()
    context_window_tokens: int | None = None
    request_usage: LLMUsage | None = None
    response_input_ids: tuple[str, ...] = ()


@dataclass(frozen=True)
class ResponseInputsEvent(AgentEvent):
    input_ids: tuple[str, ...]


@dataclass(frozen=True)
class ResponseSource:
    provider: str
    model: str
    preset: str
    fallback: bool = False


@dataclass(frozen=True)
class ResponseSourceEvent(AgentEvent):
    source: ResponseSource | None
    content: str | None = None


CompactionReason = Literal["idle", "context_pressure", "manual", "provider_native"]


@dataclass(frozen=True)
class ContextCompactionEvent(AgentEvent):
    compaction_id: str
    phase: Literal["started", "succeeded", "failed", "cancelled"]
    notify: bool = False
    reason: CompactionReason | None = None


@dataclass(frozen=True)
class RetryWaitEvent(AgentEvent):
    content: str = ""


@dataclass(frozen=True)
class RetryStatusEvent(AgentEvent):
    state: Literal["waiting", "recovered", "cleared", "exhausted"]
    attempt: int
    max_attempts: int | None
    error_kind: str
    next_retry_at: float | None = None


@dataclass(frozen=True)
class RecoveryStateEvent(AgentEvent):
    status: str
    recovery_id: str
    reason: str | None = None
    attempts: int = 0
    can_continue: bool | None = None
    failure_error_kind: str | None = None
    failure_provider: str | None = None
    failure_model: str | None = None
    failure_detail: str | None = None
    reply_preserved: bool | None = None


@dataclass(frozen=True)
class EventSink:
    publish: Callable[[AgentEvent], Awaitable[None]] | None = None
    accepts_type: Callable[[type[AgentEvent]], bool] | None = None

    def accepts(self, event_type: type[AgentEvent]) -> bool:
        return self.publish is not None and (
            self.accepts_type is None or self.accepts_type(event_type)
        )

    async def emit(self, event: AgentEvent) -> None:
        if self.publish is None:
            return
        try:
            await self.publish(event)
        except Exception:
            logger.exception("Failed to publish {}", type(event).__name__)


NO_EVENTS = EventSink()
