"""Model-message governance and compaction for agent runner requests.

This module owns model-facing message shaping, request pressure, H/delta
compaction state, and tool-result content normalization. It may return copied
messages or persisted-result placeholders, but it must not mutate an existing
session history list in place.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
from collections.abc import Awaitable, Callable
from contextvars import copy_context
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import datetime
from functools import partial
from itertools import groupby
from pathlib import Path
from typing import TYPE_CHECKING, Any, ParamSpec, Protocol, TypeVar, cast
from uuid import uuid4

from loguru import logger

from nanobot.agent.tools.tool_search import is_discovery_search
from nanobot.context_sources import drain_system_sources
from nanobot.events import NO_EVENTS, ContextCompactionEvent, EventSink
from nanobot.providers.base import (
    CONTEXT_SAFETY_BUFFER,
    SYNTHETIC_USER_CONTENT,
    CompactedRequest,
    LLMResponse,
    LLMUsage,
    ProviderCallContext,
    ProviderConversationState,
)
from nanobot.providers.conversation_state import (
    ProviderConversationStateController,
    allows_conversation_message_merge,
)
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_MESSAGE_META,
    detach_runtime_context,
    reattach_runtime_context,
)
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, is_hidden_history_message
from nanobot.session.summary import (
    SUMMARY_CONTINUATION_TEXT,
    RecoveredToolBatch,
    SessionSummaryCheckpoint,
    is_empty_summary,
)
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.helpers import (
    estimate_prompt_tokens_chain,
    maybe_persist_tool_result,
    message_content_blocks,
)
from nanobot.utils.prompt_templates import render_template
from nanobot.utils.runtime import ensure_nonempty_tool_result
from nanobot.utils.token_encoding import PromptPrefix

if TYPE_CHECKING:
    from nanobot.agent.context import TranscriptInput
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.providers.base import LLMProvider
    from nanobot.utils.llm_runtime import LLMRuntime

TranscriptBuilder = Callable[["TranscriptInput"], list[dict[str, Any]]]
SummaryTranscriptBuilder = Callable[[str], list[dict[str, Any]]]


@dataclass(frozen=True, slots=True)
class MeasuredArchivePrefix:
    """One independent request, excluding the assistant's reply."""

    provider: LLMProvider
    model: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None
    input_tokens: int

    def matches(self, runtime: LLMRuntime, messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> bool:
        return (
            self.provider is runtime.provider and self.model == runtime.model and self.tools == tools
            and _request_extends_measured(self.messages, messages)
        )

    def digest(self, runtime: LLMRuntime) -> str:
        # Delivery metadata is not part of the provider input.
        request = (
            type(self.provider).__qualname__, self.model, runtime.model_preset, runtime.snapshot_signature,
            self.tools, [{k: v for k, v in m.items() if k != "_meta"} for m in self.messages],
        )
        return hashlib.sha256(json.dumps(request, sort_keys=True, default=str).encode()).hexdigest()


@dataclass(frozen=True, slots=True)
class HistorySummary:
    text: str
    retained: int = 0  # Unmerged rows left at the end of the supplied history.
    scale: float = 1.0


def with_replay_opener(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if rows and rows[0].get("role") == "assistant":
        return [{"role": "user", "content": SYNTHETIC_USER_CONTENT}, *rows]
    return rows


class HistoryConsolidator(Protocol):
    async def __call__(
        self, rows: list[dict[str, Any]], previous: MeasuredArchivePrefix | HistorySummary | None, /,
        *, runtime: LLMRuntime = ...,
    ) -> str | HistorySummary | None: ...


ProviderCompactionConsolidator = Callable[
    [ProviderConversationState, list[dict[str, Any]]],
    Awaitable[str | None],
]

# read_file has its own bound; exempt it to avoid persist->read->persist loops.
TOOL_RESULT_OFFLOAD_EXEMPT_TOOLS = frozenset({"read_file"})
BACKFILL_CONTENT = "[Tool result unavailable — call was interrupted or lost]"
PLACEHOLDER_TEXTS = frozenset({
    "[Previous assistant message omitted.]",
})
_PreparationArgs = ParamSpec("_PreparationArgs")
_PreparationResult = TypeVar("_PreparationResult")


class ContextWindowExceededError(RuntimeError):
    """Raised before a request that exceeds its local context budget."""

    def __init__(
        self,
        *,
        session_key: str | None,
        estimated_tokens: int,
        input_budget: int,
        source: str,
    ) -> None:
        self.session_key = session_key
        self.estimated_tokens = estimated_tokens
        self.input_budget = input_budget
        self.source = source
        super().__init__(
            "Model input exceeds the local context budget "
            f"for {session_key or 'default'}: {estimated_tokens}/{input_budget} via {source}"
        )


def _request_extends_measured(
    measured: list[dict[str, Any]],
    current: list[dict[str, Any]],
) -> bool:
    return len(current) >= len(measured) and all(
        current[index] == measured[index] for index in range(len(measured))
    )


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


def _tool_call_name_is_valid(tool_call: Any) -> bool:
    """Whether a persisted OpenAI-style tool_call carries a usable name.

    Mirrors ``ToolCallRequest.has_valid_name`` for the dict shape stored in
    message history: a degenerate call with ``name=None`` / ``""`` cannot be
    executed and is rejected by upstream APIs if replayed.
    """
    if not isinstance(tool_call, dict):
        return False
    tool_call_data = cast(dict[str, Any], tool_call)
    fn = tool_call_data.get("function")
    name = cast(dict[str, Any], fn).get("name") if isinstance(fn, dict) else tool_call_data.get("name")
    return isinstance(name, str) and bool(name)


@dataclass(slots=True)
class ContextGovernanceConfig:
    provider: LLMProvider
    model: str
    tools: ToolRegistry
    workspace: Path | None
    session_key: str | None
    max_tool_result_chars: int
    context_window_tokens: int | None = None
    max_tokens: int | None = None
    token_prefix: PromptPrefix = field(default_factory=PromptPrefix, init=False, repr=False, compare=False)


@dataclass(slots=True)
class ContextCompactionState:
    """Track accepted provider input H separately from the unsent delta."""

    raw_messages: list[dict[str, Any]]
    accepted_messages: list[dict[str, Any]]
    raw_accepted_boundary: int
    summary_transcript_builder: SummaryTranscriptBuilder
    consolidate_history: HistoryConsolidator
    consolidate_provider_compaction: ProviderCompactionConsolidator | None
    summary_checkpoint: SessionSummaryCheckpoint | None = None
    recovered_batch: RecoveredToolBatch | None = None
    recovered_prefix_summary: str | None = None

    @classmethod
    def from_transcript(
        cls,
        transcript_input: TranscriptInput,
        transcript_builder: TranscriptBuilder,
        consolidate_history: HistoryConsolidator,
        consolidate_provider_compaction: ProviderCompactionConsolidator | None,
    ) -> tuple[list[dict[str, Any]], ContextCompactionState]:
        """Build the raw transcript and its initial H/delta boundary."""
        messages = list(transcript_builder(transcript_input))
        recovered = transcript_input.recovered_batch
        accepted_history_boundary = recovered.transcript_boundary if recovered else 1 + len(transcript_input.history)

        def build_summary_transcript(summary: str) -> list[dict[str, Any]]:
            return transcript_builder(
                replace(
                    transcript_input,
                    history=[], history_positions=(),
                    current_message=None,
                    media=None,
                    session_summary={
                        "text": summary,
                        "last_active": datetime.now().astimezone().isoformat(),
                    },
                    runtime_context_blocks=None,
                )
            )

        accepted = deepcopy(messages[:accepted_history_boundary])
        if transcript_input.session_summary:
            accepted[1:] = with_replay_opener(accepted[1:])
        return messages, cls(
            raw_messages=messages,
            accepted_messages=accepted,
            raw_accepted_boundary=accepted_history_boundary,
            recovered_batch=recovered,
            recovered_prefix_summary=(
                (transcript_input.session_summary or {}).get("text") or "(nothing)"
                if recovered and accepted_history_boundary == 1 else None
            ),
            summary_transcript_builder=build_summary_transcript,
            consolidate_history=consolidate_history,
            consolidate_provider_compaction=consolidate_provider_compaction,
        )

    @classmethod
    def from_messages(
        cls,
        messages: list[dict[str, Any]],
        consolidate_history: HistoryConsolidator,
        consolidate_provider_compaction: ProviderCompactionConsolidator | None,
    ) -> ContextCompactionState:
        """Create compaction state for a standalone runner transcript."""
        return cls(
            raw_messages=messages,
            accepted_messages=deepcopy(messages),
            raw_accepted_boundary=len(messages),
            summary_transcript_builder=cls.summary_builder(messages),
            consolidate_history=consolidate_history,
            consolidate_provider_compaction=consolidate_provider_compaction,
        )

    @staticmethod
    def summary_builder(raw_messages: list[dict[str, Any]]) -> SummaryTranscriptBuilder:
        instruction_prefix: list[dict[str, Any]] = []
        for message in raw_messages:
            if message.get("role") not in {"system", "developer"}:
                break
            instruction_prefix.append(dict(message))

        def build_summary_transcript(summary: str) -> list[dict[str, Any]]:
            if is_empty_summary(summary):
                return deepcopy(instruction_prefix)
            archived_context = f"[Archived Context Summary]\n\n{summary}"
            prefix = deepcopy(instruction_prefix)
            for index in range(len(prefix) - 1, -1, -1):
                content = prefix[index].get("content")
                if isinstance(content, str):
                    prefix[index]["content"] = (
                        f"{content}\n\n---\n\n{archived_context}"
                    )
                    return prefix
            return [{"role": "system", "content": archived_context}, *prefix]

        return build_summary_transcript

    def request_messages(
        self,
        raw_messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        # Preparation reads these rows and detaches the provider-facing copy.
        return self.accepted_messages + raw_messages[self.raw_accepted_boundary:]

    def accept_request(self, snapshot: list[dict[str, Any]], *, raw_boundary: int) -> None:
        """Keep the detached request snapshot and its position in the raw transcript."""
        self.accepted_messages = snapshot
        self.raw_accepted_boundary = raw_boundary


@dataclass(slots=True)
class ModelRequestState:
    """Context state shared by every provider request in one runner turn."""

    config: ContextGovernanceConfig
    conversation: ProviderConversationStateController
    compaction: ContextCompactionState
    checkpoint_summary: Callable[[SessionSummaryCheckpoint], Awaitable[None]] | None = None
    usage: LLMUsage | None = None
    request_is_resumed: bool = False
    request_input_tokens: int | None = None
    messages: list[dict[str, Any]] | None = None
    tool_definitions: list[dict[str, Any]] | None = None
    provider_compaction_applied: bool = False
    compacted_tool_results: set[str] = field(default_factory=set)
    events: EventSink = NO_EVENTS
    request_run_id: str = field(default_factory=lambda: uuid4().hex)
    request_sequence: int = 0
    request_usage: LLMUsage | None = None
    # Current response targets, shared by requests that recover the same answer.
    response_input_ids: tuple[str, ...] = ()
    # Reported usage per runner round; recovery requests update the same slot.
    recent_round_usages: list[LLMUsage | None] = field(default_factory=list)

    def measured_prefix(self) -> MeasuredArchivePrefix | None:
        if (
            self.messages is None or self.usage is None or self.usage.source != "reported"
            or self.usage.request_count != 1 or self.usage.input_tokens <= 0
            or self.request_is_resumed or self.provider_compaction_applied
        ):
            return None
        return MeasuredArchivePrefix(
            self.config.provider, self.config.model, self.messages, self.tool_definitions, self.usage.input_tokens,
        )

    async def commit_summary(self, text: str, boundary: int, replacements: dict[str, str] | None = None) -> None:
        recovered = self.compaction.recovered_batch
        if recovered is not None and recovered.transcript_boundary < boundary:
            recovered = None
        summary = SessionSummaryCheckpoint(text, boundary, recovered, replacements if recovered else None)
        if self.checkpoint_summary is not None:
            await shield_and_drain(self.checkpoint_summary(summary))
        self.compaction.summary_checkpoint = summary
        self.compaction.recovered_batch = None


class ContextGovernor:
    """Own model-request context while preserving persisted history."""

    def __init__(self) -> None:
        self._preparation_slots = asyncio.Semaphore(1)
        self._preparation_jobs: set[Awaitable[object]] = set()

    async def prepare_in_background(
        self, operation: Callable[_PreparationArgs, _PreparationResult],
        *args: _PreparationArgs.args, **kwargs: _PreparationArgs.kwargs,
    ) -> _PreparationResult:
        """Run read-only prompt preparation with one physical job at a time."""
        await self._preparation_slots.acquire()
        context = copy_context()

        def prepare() -> _PreparationResult:
            return context.run(operation, *args, **kwargs)

        try:
            future = asyncio.get_running_loop().run_in_executor(None, prepare)
        except BaseException:
            self._preparation_slots.release()
            raise
        self._preparation_jobs.add(future)

        def finished(done: asyncio.Future[_PreparationResult]) -> None:
            self._preparation_jobs.discard(done)
            self._preparation_slots.release()
            if not done.cancelled():
                done.exception()

        future.add_done_callback(finished)
        # The caller can stop immediately; its worker holds the slot until it exits.
        return await asyncio.shield(future)

    @staticmethod
    def _merge_message_content(left: Any, right: Any) -> str | list[dict[str, Any]]:
        if isinstance(left, str) and isinstance(right, str):
            return f"{left}\n\n{right}" if left else right

        return message_content_blocks(left) + message_content_blocks(right)

    @staticmethod
    def _is_scheduled_result(row: dict[str, Any]) -> bool:
        marker = row.get(HIDDEN_HISTORY_META)
        return (
            row.get("role") == "user" and isinstance(marker, dict)
            and cast(dict[str, Any], marker).get("kind") == "cron_result"
            and allows_conversation_message_merge(row)
        )

    @classmethod
    def merge_adjacent_users(
        cls,
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Merge compatible consecutive inputs only in the model-facing copy."""
        prepared: list[dict[str, Any]] = []
        for source in messages:
            injection = deepcopy(source)
            if (
                prepared
                and injection.get("role") == "user"
                and prepared[-1].get("role") == "user"
                and injection.get("content") != SUMMARY_CONTINUATION_TEXT
                and prepared[-1].get("content") != SUMMARY_CONTINUATION_TEXT
                and not is_hidden_history_message(injection)
                and not is_hidden_history_message(prepared[-1])
                and allows_conversation_message_merge(injection)
                and allows_conversation_message_merge(prepared[-1])
            ):
                merged = dict(prepared[-1])
                left_meta = _message_meta(merged)
                right_meta = _message_meta(injection)
                detached_left = _split_runtime_context(merged, left_meta)
                detached_right = _split_runtime_context(injection, right_meta)
                if detached_left is not None and detached_right is not None:
                    left_content, left_sources, left_blocks = detached_left
                    right_content, right_sources, right_blocks = detached_right
                    merged_content = cls._merge_message_content(left_content, right_content)
                    context_blocks = [*left_blocks, *right_blocks]
                    if context_blocks:
                        merged_content, marker = reattach_runtime_context(
                            merged_content,
                            [*left_sources, *right_sources],
                            context_blocks,
                        )
                        internal_meta = dict(left_meta)
                        for key, value in right_meta.items():
                            internal_meta.setdefault(key, value)
                        internal_meta[RUNTIME_CONTEXT_MESSAGE_META] = marker
                        merged["_meta"] = internal_meta
                    merged["content"] = merged_content
                else:
                    merged["content"] = cls._merge_message_content(
                        merged.get("content"),
                        injection.get("content"),
                    )
                prepared[-1] = merged
                continue
            prepared.append(injection)

        # Keep every raw result separate for history. The inbox already verified
        # the destination; give the model a single numbered request for the batch.
        projected: list[dict[str, Any]] = []
        for scheduled, rows in groupby(prepared, cls._is_scheduled_result):
            if not scheduled:
                projected.extend(rows)
                continue
            batch = list(rows)
            first = batch[0]
            if len(batch) > 1:
                first["content"] = render_template(
                    "agent/cron_result_batch.md", results=[row["content"] for row in batch], strip=True,
                )
            projected.append(first)
        return projected

    def prepare_messages_for_model(
        self,
        config: ContextGovernanceConfig,
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Build the normalized model-facing copy of a raw transcript."""
        governed = self.prepare_for_model(config, messages)
        return self.merge_adjacent_users(governed)

    def prepare_for_model(
        self,
        config: ContextGovernanceConfig,
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        updated = self.strip_placeholder_assistant_messages(messages)
        updated = self.strip_malformed_tool_calls(updated)
        updated = self.drop_orphan_tool_results(updated)
        updated = self.backfill_missing_tool_results(updated)
        return self.apply_tool_result_budget(config, updated)

    def ensure_request_fits(
        self,
        config: ContextGovernanceConfig,
        messages: list[dict[str, Any]],
        *,
        tool_definitions: list[dict[str, Any]] | None,
        token_scale: float = 1.0,
    ) -> int | None:
        """Validate an exact model request and return its scaled input size."""
        if not config.context_window_tokens:
            return None
        budget = self.input_budget(config)
        estimated, source = estimate_prompt_tokens_chain(
            config.provider,
            config.model,
            messages,
            tool_definitions,
        )
        estimated = math.ceil(estimated * token_scale)
        if budget > 0 and estimated <= budget:
            return estimated
        raise ContextWindowExceededError(
            session_key=config.session_key,
            estimated_tokens=estimated,
            input_budget=budget,
            source=source,
        )

    def _fit_pending_file_reads(
        self,
        config: ContextGovernanceConfig,
        messages: list[dict[str, Any]],
        delta_messages: list[dict[str, Any]],
        *,
        tool_definitions: list[dict[str, Any]] | None,
        token_scale: float = 1.0,
    ) -> tuple[list[dict[str, Any]], dict[str, str], int | None]:
        notice = (
            "Error: read_file result was not sent because the combined request exceeds "
            "the context budget. No file was modified by this recovery. Read one file at a time "
            "with a smaller offset/limit range; for large single-line JSON, use exec "
            "to select only the needed records or fields."
        )
        pending_ids = {
            message.get("tool_call_id") for message in delta_messages
            if message.get("role") == "tool" and message.get("name") == "read_file"
            and isinstance(message.get("tool_call_id"), str)
        }
        candidates = iter(sorted(
            (
                index for index, message in enumerate(messages)
                if message.get("role") == "tool"
                and message.get("tool_call_id") in pending_ids
                and isinstance(message.get("content"), str)
                and len(message["content"].encode("utf-8")) > len(notice)
            ),
            key=lambda index: len(messages[index]["content"].encode("utf-8")),
            reverse=True,
        ))
        prepared = list(messages)
        replacements: dict[str, str] = {}
        while True:
            try:
                tokens = self.ensure_request_fits(
                    config, prepared, tool_definitions=tool_definitions, token_scale=token_scale,
                )
                return prepared, replacements, tokens
            except ContextWindowExceededError:
                index = next(candidates, None)
                if index is None:
                    raise
                # Only unread results can change. Record the same text for replay,
                # so a later turn does not restore content the model never received.
                replacements[prepared[index]["tool_call_id"]] = notice
                prepared[index] = {**prepared[index], "content": notice}

    def request_pressure(
        self,
        config: ContextGovernanceConfig,
        messages: list[dict[str, Any]],
        usage: LLMUsage | None,
        *,
        usage_matches_messages: bool,
        usage_prefixes_messages: bool,
        tool_definitions: list[dict[str, Any]] | None,
        request_context_tokens: int | None = None,
    ) -> tuple[int | None, tuple[int, str] | None]:
        """Share the same prompt measurement between output sizing and compaction."""
        if not config.context_window_tokens:
            return None, None
        budget = self.input_budget(config)
        if request_context_tokens is not None:
            measured = request_context_tokens
            source = "resumed provider state plus pending messages"
        elif (
            usage_matches_messages
            and usage is not None
            and usage.context_tokens is not None
        ):
            measured = usage.context_tokens
            source = "matching provider usage"
        else:
            measured, source = estimate_prompt_tokens_chain(
                config.provider,
                config.model,
                messages,
                tool_definitions,
                prefix=config.token_prefix,
            )
            if (
                usage_prefixes_messages
                and usage is not None
                and usage.reported_tokens > 0
                and usage.context_tokens is not None
                and usage.context_tokens > measured
            ):
                measured = usage.context_tokens
                source = "prior provider usage plus pending messages"
        if budget > 0 and measured < budget:
            return measured, None
        return measured, (measured, source)

    async def summarize_provider_compaction(
        self,
        state: ModelRequestState,
        response: LLMResponse,
        *,
        current_request_boundary: int | None,
    ) -> None:
        """Materialize the exact input replaced by provider-native compaction."""
        compaction = state.compaction
        if response.provider_compaction_applied:
            # Native compaction can omit results while the local transcript keeps
            # their full text. They no longer prove what the model can read.
            replaced_messages = (
                compaction.accepted_messages
                if response.provider_compaction_scope == "prior_context"
                else state.messages or []
            )
            state.compacted_tool_results.update(
                message["tool_call_id"] for message in replaced_messages
                if message.get("role") == "tool"
                and isinstance(message.get("tool_call_id"), str)
            )
            if response.provider_compaction_event_id is None:
                response.provider_compaction_event_id = uuid4().hex
                await shield_and_drain(state.events.emit(ContextCompactionEvent(
                    response.provider_compaction_event_id, "succeeded", reason="provider_native",
                )))
        if (
            not response.provider_compaction_applied
            or response.provider_compaction_state is None
            or compaction.consolidate_provider_compaction is None
        ):
            return

        if response.provider_compaction_scope == "prior_context":
            accepted_messages = compaction.accepted_messages
            transcript_boundary = compaction.raw_accepted_boundary
        elif (
            response.provider_compaction_scope == "current_request"
            and state.messages is not None
            and current_request_boundary is not None
        ):
            accepted_messages = state.messages
            transcript_boundary = current_request_boundary
        else:
            logger.warning(
                "Ignoring provider compaction with missing request-boundary scope for {}",
                state.config.session_key or "default",
            )
            return

        summary = await compaction.consolidate_provider_compaction(
            response.provider_compaction_state,
            await self.prepare_in_background(deepcopy, accepted_messages),
        )
        if not summary:
            return
        await state.commit_summary(summary, transcript_boundary)

    def _archive_rows(self, state: ModelRequestState) -> tuple[list[dict[str, Any]], list[int]]:
        """Restore user boundaries only if they reproduce the accepted provider input."""
        compaction = state.compaction
        accepted = self.prepare_messages_for_model(state.config, compaction.accepted_messages)
        checkpoint = compaction.summary_checkpoint
        start = checkpoint.transcript_boundary if checkpoint else 0
        end = compaction.raw_accepted_boundary
        while start < end and compaction.raw_messages[start].get("role") in ("system", "developer"):
            start += 1
        rows = self.prepare_for_model(state.config, [
            dict(row, _source_index=i) for i, row in enumerate(compaction.raw_messages[start:end], start)
        ])
        # Normalization drops placeholders and inserts missing tool results.
        positions = [row.pop("_source_index", -1) for row in rows]
        merged = self.merge_adjacent_users(rows)
        if merged and accepted[-len(merged):] == merged:
            return [*accepted[:-len(merged)], *rows], positions
        return accepted, []

    async def _compact_request_history(
        self,
        state: ModelRequestState,
        pending: list[dict[str, Any]],
        pressure: tuple[int, str],
        *,
        tool_definitions: list[dict[str, Any]] | None,
        owner: ModelRequestState | None = None,
    ) -> CompactedRequest:
        compaction = state.compaction
        measured, _source = pressure
        compaction_id = uuid4().hex
        await state.events.emit(
            ContextCompactionEvent(compaction_id=compaction_id, phase="started", reason="context_pressure"),
        )
        try:
            delta_messages = await self.prepare_in_background(deepcopy, pending)
            rows, positions = await self.prepare_in_background(self._archive_rows, state)
            # A previous checkpoint may already cover everything before the
            # recovered batch. Its system prefix alone needs no archive call.
            summary = (compaction.recovered_prefix_summary if compaction.raw_accepted_boundary == 1 else None)
            summary = summary or await compaction.consolidate_history(rows, state.measured_prefix())
            # The retry question comes *after* the recovered call/result pair.
            needs_opener = compaction.recovered_batch is not None and delta_messages and delta_messages[0].get("tool_calls")
            while summary:
                if isinstance(summary, str):
                    summary = HistorySummary(summary)
                replay = await self.prepare_in_background(compaction.summary_transcript_builder, summary.text)
                if summary.retained:
                    replay.extend(with_replay_opener(rows[-summary.retained:]))
                elif needs_opener or not any(m.get("role") == "user" for m in delta_messages):
                    replay.append({"role": "user", "content": SUMMARY_CONTINUATION_TEXT})
                prepared = await self.prepare_in_background(
                    self.prepare_messages_for_model, state.config, [*replay, *delta_messages],
                )
                try:
                    prepared, replacements, input_tokens = await self.prepare_in_background(
                        self._fit_pending_file_reads, state.config, prepared, delta_messages,
                        tool_definitions=tool_definitions, token_scale=summary.scale,
                    )
                    break
                except ContextWindowExceededError:
                    if not summary.retained:
                        raise
                    # Only accepted messages belong in the next summary, never the pending input.
                    summary = await compaction.consolidate_history(replay, summary)
            else:
                raise ContextWindowExceededError(
                    session_key=state.config.session_key,
                    estimated_tokens=measured,
                    input_budget=self.input_budget(state.config),
                    source=_source,
                )
            boundary = compaction.raw_accepted_boundary
            if summary.retained:
                if summary.retained > len(positions) or positions[-summary.retained] <= 0:
                    raise ValueError("Cannot map the retained history to the original transcript")
                boundary = positions[-summary.retained]

            # A failed fallback must leave the transcript intact for the next candidate.
            async def commit() -> None:
                for message in compaction.raw_messages[compaction.raw_accepted_boundary:]:
                    if message.get("role") == "tool" and message.get("tool_call_id") in replacements:
                        message["content"] = replacements[message["tool_call_id"]]
                live = owner or state
                live.conversation.replace_transcript(compaction.raw_messages)
                live.usage = None
                await live.commit_summary(summary.text, boundary, replacements)
                live.compaction.accepted_messages = replay
                live.messages = prepared
                live.request_is_resumed = False

            if owner is None:
                await commit()
        except (Exception, asyncio.CancelledError) as exc:
            await state.events.emit(
                ContextCompactionEvent(
                    compaction_id=compaction_id,
                    phase="cancelled" if isinstance(exc, asyncio.CancelledError) else "failed",
                    reason="context_pressure",
                ),
            )
            raise
        async def publish_success() -> None:
            if (sources := drain_system_sources()) is not None:
                await state.events.emit(sources)
            await state.events.emit(
                ContextCompactionEvent(
                    compaction_id=compaction_id,
                    phase="succeeded",
                    reason="context_pressure",
                ),
            )

        await shield_and_drain(publish_success())
        return CompactedRequest(prepared, commit if owner is not None else None, input_tokens)

    async def prepare_request(
        self,
        state: ModelRequestState,
        messages: list[dict[str, Any]],
        *,
        tool_definitions: list[dict[str, Any]] | None,
        transcript: list[dict[str, Any]] | None = None,
    ) -> tuple[list[dict[str, Any]], ProviderCallContext | None]:
        """Prepare or compact and record the exact provider payload."""
        prepared = await self.prepare_in_background(
            self.prepare_messages_for_model, state.config, messages,
        )
        model_messages: list[dict[str, Any]] | None = prepared
        supplemental_messages: list[dict[str, Any]] | None = None
        request_context_tokens = None
        if transcript is not None:
            if tool_definitions is None:
                model_messages = None
                supplemental_messages = [prepared[-1]]
            request_context_tokens = await self.prepare_in_background(
                state.conversation.estimate_request_context_tokens, transcript,
                model_messages=model_messages,
                supplemental_messages=supplemental_messages,
                tool_definitions=tool_definitions,
            )
        usage_matches_messages = (
            state.messages is not None
            and prepared == state.messages
            and tool_definitions == state.tool_definitions
        )
        usage_prefixes_messages = (
            state.messages is not None
            and tool_definitions == state.tool_definitions
            and _request_extends_measured(state.messages, prepared)
        )
        state.request_input_tokens, pressure = await self.prepare_in_background(
            self.request_pressure, state.config,
            prepared,
            state.usage,
            usage_matches_messages=usage_matches_messages,
            usage_prefixes_messages=usage_prefixes_messages,
            tool_definitions=tool_definitions,
            request_context_tokens=request_context_tokens,
        )
        provider_context = (
            state.conversation.prepare_request(
                transcript,
                context_window_tokens=state.config.context_window_tokens,
                model_messages=model_messages,
                supplemental_messages=supplemental_messages,
            )
            if transcript is not None
            else state.conversation.independent_request_context(
                context_window_tokens=state.config.context_window_tokens,
            )
        )
        pending = messages[len(state.compaction.accepted_messages):]
        if pressure is not None:
            input_budget = self.input_budget(state.config)
            if (
                input_budget > 0
                and provider_context is not None
                and provider_context.conversation_state is not None
                and state.config.provider.supports_pre_request_compaction(state.config.model) is True
            ):
                # Keep the resumable state until its owner has compacted it. Inline
                # server compaction alone cannot make an oversized request safe.
                provider_context = replace(provider_context, compaction_input_budget=input_budget)
                logger.info(
                    "Request requires provider pre-request compaction for {}: tokens={} budget={} via {}",
                    state.config.session_key or "default", pressure[0], input_budget, pressure[1],
                )
            else:
                compacted = await self._compact_request_history(
                    state, pending, pressure, tool_definitions=tool_definitions,
                )
                prepared = compacted.messages
                state.request_input_tokens = compacted.input_tokens
                provider_context = state.conversation.independent_request_context(
                    context_window_tokens=state.config.context_window_tokens,
                )
        async def prepare_fallback(runtime: LLMRuntime, candidate: list[dict[str, Any]]) -> CompactedRequest | None:
            config = replace(
                state.config, provider=runtime.provider, model=runtime.model,
                context_window_tokens=runtime.context_window_tokens, max_tokens=runtime.generation.max_tokens,
            )
            tokens, pressure = await self.prepare_in_background(
                self.request_pressure, config, candidate, None, usage_matches_messages=False,
                usage_prefixes_messages=False, tool_definitions=tool_definitions,
            )
            if pressure is None:
                return CompactedRequest(candidate, input_tokens=tokens)
            compaction = replace(state.compaction, consolidate_history=partial(state.compaction.consolidate_history, runtime=runtime))
            return await self._compact_request_history(
                replace(state, config=config, compaction=compaction, usage=None), pending, pressure,
                tool_definitions=tool_definitions, owner=state,
            )

        if state.events.publish is not None or isinstance(state.config.provider, FallbackProvider):
            provider_context = replace(
                provider_context or ProviderCallContext(), events=state.events, prepare_fallback=prepare_fallback,
            )
        state.request_is_resumed = provider_context is not None and provider_context.conversation_state is not None
        # Prior snapshots are already detached from model and hook mutations.
        # Compaction rewrites the prefix, so always snapshot its result in full.
        prefix = state.messages if (
            usage_prefixes_messages and pressure is None and state.messages is not None
            and len(messages) >= len(state.messages)
            and all(messages[i] is row for i, row in enumerate(state.messages))
        ) else None
        state.messages, state.tool_definitions = await self.prepare_in_background(
            self._request_snapshot, prepared, tool_definitions, prefix,
        )
        return prepared, provider_context

    @staticmethod
    def _request_snapshot(
        messages: list[dict[str, Any]],
        tool_definitions: list[dict[str, Any]] | None,
        prefix: list[dict[str, Any]] | None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
        snapshot = prefix + deepcopy(messages[len(prefix):]) if prefix else deepcopy(messages)
        return snapshot, deepcopy(tool_definitions)

    @staticmethod
    def input_budget(config: ContextGovernanceConfig) -> int:
        if not config.context_window_tokens:
            return 0

        provider_max_tokens = getattr(
            getattr(config.provider, "generation", None),
            "max_tokens",
            4096,
        )
        max_output = config.max_tokens if isinstance(config.max_tokens, int) else (
            provider_max_tokens if isinstance(provider_max_tokens, int) else 4096
        )
        budget = config.context_window_tokens - max_output - CONTEXT_SAFETY_BUFFER
        return budget if budget > 0 else 0

    @staticmethod
    def normalize_tool_result(
        config: ContextGovernanceConfig,
        tool_call_id: str,
        tool_name: str,
        result: Any,
    ) -> Any:
        result = ensure_nonempty_tool_result(tool_name, result)
        if tool_name in TOOL_RESULT_OFFLOAD_EXEMPT_TOOLS or is_discovery_search(config.tools, tool_name):
            return result

        def normalize_text(text: str, call_id: str) -> str:
            return maybe_persist_tool_result(
                config.workspace,
                config.session_key,
                call_id,
                text,
                max_chars=config.max_tool_result_chars,
            )

        if isinstance(result, str):
            return normalize_text(result, tool_call_id)
        if not isinstance(result, list):
            return result

        # Validate the whole list before writing any block.
        result = cast(list[object], result)
        blocks: list[dict[str, Any]] = []
        for raw_block in result:
            if not isinstance(raw_block, dict):
                return result
            block = cast(dict[str, Any], raw_block)
            if not isinstance(block.get("type"), str):
                return result
            if block["type"] == "text" and not isinstance(block.get("text"), str):
                return result
            blocks.append(block)
        # Image redaction must not change how neighboring text is normalized.
        return [
            {**block, "text": normalize_text(block["text"], f"{tool_call_id}_text_{index}")}
            if block["type"] == "text" else block
            for index, block in enumerate(blocks)
        ]

    @staticmethod
    def strip_placeholder_assistant_messages(
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Remove assistant messages that are compaction placeholders.

        Messages like ``[Previous assistant message omitted.]`` carry no useful
        context for the model and can cause it to repeatedly attempt tool calls
        that previously failed, producing malformed responses in a loop.
        Consecutive same-role messages that result from removal are handled
        downstream by the provider's merge-consecutive logic. Only the
        model-facing copy is repaired; the persisted transcript is untouched
        (a copy is returned, or the same list object when nothing changes).
        """
        updated: list[dict[str, Any]] | None = None
        for idx, msg in enumerate(messages):
            if msg.get("role") != "assistant":
                if updated is not None:
                    updated.append(msg)
                continue
            content = msg.get("content", "")
            text = content if isinstance(content, str) else ""
            is_placeholder = text.strip() in PLACEHOLDER_TEXTS
            has_tool_calls = bool(msg.get("tool_calls"))
            if is_placeholder and not has_tool_calls:
                if updated is None:
                    updated = list(messages[:idx])
                logger.debug(
                    "Stripping placeholder assistant message from history: {!r}",
                    text[:60],
                )
                continue
            if updated is not None:
                updated.append(msg)
        if updated is None:
            return messages
        return updated

    @staticmethod
    def strip_malformed_tool_calls(
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Drop persisted assistant tool_calls whose name is missing/non-string.

        A degenerate tool call (``name=None`` or ``""``) that slipped into the
        saved history before this guard existed gets replayed on every turn and
        makes upstream APIs reject the whole request
        (``messages.content.N.tool_use.name: Input should be a valid string``),
        permanently wedging the session. Removing the bad call here lets the
        existing orphan-result cleanup drop its now-dangling tool result, so a
        polluted session self-heals on its next turn. The persisted transcript
        is left untouched; only the model-facing copy is repaired (a copy is
        returned, or the same list object when nothing changes).
        """
        updated: list[dict[str, Any]] | None = None
        for idx, msg in enumerate(messages):
            if msg.get("role") != "assistant":
                if updated is not None:
                    updated.append(msg)
                continue
            calls = msg.get("tool_calls")
            if not calls:
                if updated is not None:
                    updated.append(msg)
                continue
            kept = [tc for tc in cast(list[Any], calls) if _tool_call_name_is_valid(tc)]
            if len(kept) == len(calls):
                if updated is not None:
                    updated.append(msg)
                continue
            if updated is None:
                updated = [dict(m) for m in messages[:idx]]
            logger.warning(
                "Stripping {} malformed tool_call(s) with missing/non-string "
                "name from assistant history before request",
                len(calls) - len(kept),
            )
            repaired = dict(msg)
            if kept:
                repaired["tool_calls"] = kept
            else:
                repaired.pop("tool_calls", None)
            # An assistant turn with neither content nor any valid tool call is
            # itself invalid upstream; drop it entirely in that case.
            has_content = bool(repaired.get("content"))
            if not kept and not has_content:
                continue
            updated.append(repaired)

        if updated is None:
            return messages
        return updated

    @staticmethod
    def drop_orphan_tool_results(
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Drop invalid tool results before history is sent back to providers."""
        declared: set[str] = set()
        fulfilled: set[str] = set()
        updated: list[dict[str, Any]] | None = None
        for idx, msg in enumerate(messages):
            role = msg.get("role")
            if role == "assistant":
                for tc in cast(list[Any], msg.get("tool_calls") or []):
                    if isinstance(tc, dict):
                        tool_call = cast(dict[str, Any], tc)
                        if tool_call.get("id"):
                            declared.add(str(tool_call["id"]))
            if role == "tool":
                tid = msg.get("tool_call_id")
                tid_str = str(tid) if tid else ""
                if not tid_str or tid_str not in declared or tid_str in fulfilled:
                    if updated is None:
                        updated = [dict(m) for m in messages[:idx]]
                    continue
                fulfilled.add(tid_str)
            if updated is not None:
                updated.append(dict(msg))

        if updated is None:
            return messages
        return updated

    @staticmethod
    def backfill_missing_tool_results(
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Insert synthetic error results for assistant tool_calls with missing tool outputs."""
        declared: list[tuple[int, str, str]] = []
        fulfilled: set[str] = set()
        for idx, msg in enumerate(messages):
            role = msg.get("role")
            if role == "assistant":
                for tc in cast(list[Any], msg.get("tool_calls") or []):
                    if isinstance(tc, dict):
                        name = ""
                        tool_call = cast(dict[str, Any], tc)
                        if tool_call.get("id"):
                            func = tool_call.get("function")
                            if isinstance(func, dict):
                                func_data = cast(dict[str, Any], func)
                                raw_name = func_data.get("name", "")
                                name = raw_name if isinstance(raw_name, str) else str(raw_name)
                            declared.append((idx, str(tool_call["id"]), name))
            elif role == "tool":
                tid = msg.get("tool_call_id")
                if tid:
                    fulfilled.add(str(tid))

        missing = [(ai, cid, name) for ai, cid, name in declared if cid not in fulfilled]
        if not missing:
            return messages

        updated = list(messages)
        offset = 0
        for assistant_idx, call_id, name in missing:
            insert_at = assistant_idx + 1 + offset
            while insert_at < len(updated) and updated[insert_at].get("role") == "tool":
                insert_at += 1
            updated.insert(insert_at, {
                "role": "tool",
                "tool_call_id": call_id,
                "name": name,
                "content": BACKFILL_CONTENT,
            })
            offset += 1
        return updated

    def apply_tool_result_budget(
        self,
        config: ContextGovernanceConfig,
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        updated = messages
        for idx, message in enumerate(messages):
            if message.get("role") != "tool":
                continue
            normalized = self.normalize_tool_result(
                config,
                str(message.get("tool_call_id") or f"tool_{idx}"),
                str(message.get("name") or "tool"),
                message.get("content"),
            )
            if normalized != message.get("content"):
                if updated is messages:
                    updated = [dict(m) for m in messages]
                updated[idx]["content"] = normalized
        return updated
