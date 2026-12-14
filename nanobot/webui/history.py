from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from nanobot.bus.events import INBOUND_META_LOCAL_MEDIA
from nanobot.session.display_history import HistoryFact, HistoryKind, HistoryReader
from nanobot.session.history_graph import expand_graph_fields
from nanobot.webui.session_identity import webui_chat_id

MODEL_PROJECTED_INPUT = "_model_projected_input"
_EVENTS = {
    "user": HistoryKind.INPUT,
    "message": HistoryKind.ANSWER,
    "stream_end": HistoryKind.ANSWER_SEGMENT,
    "reasoning_end": HistoryKind.REASONING_SEGMENT,
    "file_edit": HistoryKind.FILE_ACTIVITY,
    "turn_end": HistoryKind.COMPLETION,
    "fork_marker": HistoryKind.FORK_BOUNDARY,
    "context_compaction": HistoryKind.COMPACTION,
    "model_request": HistoryKind.MODEL_REQUEST,
    "delta": HistoryKind.ANSWER_FRAGMENT,
    "reasoning_delta": HistoryKind.REASONING_FRAGMENT,
}
_MESSAGE_KINDS = {
    "reasoning": HistoryKind.REASONING,
    "progress": HistoryKind.PROGRESS,
    "tool_hint": HistoryKind.TOOL_ACTIVITY,
}
_FACT_KIND_TO_EVENT: dict[HistoryKind, tuple[str, str | None]] = {
    **{kind: (event, None) for event, kind in _EVENTS.items()},
    **{kind: ("message", name) for name, kind in _MESSAGE_KINDS.items()},
}
_CONTENT_FIELDS = frozenset({
    "text", "media_paths", "media", "media_urls", "reply_to", "agent_ui", "cli_apps", "mcp_presets", "session_mentions",
    "session_message", "input_id", "response_input_ids", INBOUND_META_LOCAL_MEDIA, "tool_events", "edits", "source", "response_sources", "resuming",
    "merge_next", "latency_ms", "usage", "round_usages", "context_window_tokens", "goal_state",
    "outcome", "failure_kind", "failure_error_kind", "failure_attempts", "failure_message",
    "transcript_incomplete", "stream_id", "text_from_seq", "compaction_id", "phase", "reason", "render_as",
    "side_channel", MODEL_PROJECTED_INPUT,
    "request_usage", "request_id", "run_id", "sequence", "context_graph", "context_snapshot",
})


def fact_from_record(record: Mapping[str, Any]) -> HistoryFact:
    """Parse the channel boundary once; core storage never sees event/chat_id keys."""
    event = record.get("event")
    if event not in _EVENTS:
        raise ValueError(f"unsupported history event: {event!r}")
    kind = _EVENTS[event]
    if event == "message":
        message_kind = record.get("kind")
        if message_kind is not None and message_kind not in _MESSAGE_KINDS:
            raise ValueError(f"unsupported history message kind: {message_kind!r}")
        if isinstance(message_kind, str):
            kind = _MESSAGE_KINDS[message_kind]
    created = record.get("created_at_ms", 0)
    if isinstance(created, bool) or not isinstance(created, int | float) or not 0 <= created < 10**16:
        raise ValueError("invalid history timestamp")
    sequence = record.get("turn_seq")
    if sequence is not None and (isinstance(sequence, bool) or not isinstance(sequence, int) or sequence < 0):
        raise ValueError("invalid history sequence")
    start = record.get("text_from_seq")
    if start is not None and (isinstance(start, bool) or not isinstance(start, int)
                              or sequence is None or not 0 <= start <= sequence):
        raise ValueError("invalid history text coverage")
    turn_id, phase = record.get("turn_id"), record.get("turn_phase")
    if turn_id is not None and (not isinstance(turn_id, str) or len(turn_id) > 128):
        raise ValueError("invalid history turn identity")
    if phase is not None and not isinstance(phase, str):
        raise ValueError("invalid history phase")
    fact = HistoryFact(kind, {key: value for key, value in record.items() if key in _CONTENT_FIELDS},
                       turn_id, phase, sequence, int(created))
    return fact


def record_from_fact(fact: HistoryFact, key: str, *, expand_graphs: bool = True) -> dict[str, Any]:
    event, message_kind = _FACT_KIND_TO_EVENT[fact.kind]
    record = {"event": event, "chat_id": webui_chat_id(key), **(expand_graph_fields(fact.content) if expand_graphs else fact.content),
              "created_at_ms": fact.created_at_ms}
    if message_kind:
        record["kind"] = message_kind
    if fact.turn_id is not None:
        record["turn_id"] = fact.turn_id
    if fact.phase is not None:
        record["turn_phase"] = fact.phase
    if fact.sequence is not None:
        record["turn_seq"] = fact.sequence
    return record


def records_from_entries(
    history: HistoryReader, ordinal: int, entries: Sequence[tuple[int, HistoryFact]],
) -> list[dict[str, Any]]:
    return [{**record_from_fact(fact, history.key, expand_graphs=False),
             "_webui_replay_identity": f"turn:{ordinal}:record:{position}"}
            for position, fact in entries]


def turn_record_page(
    history: HistoryReader, ordinal: int, *, start: int, end: int, reverse: bool,
    max_records: int, max_bytes: int, allow_oversized: bool = False,
) -> tuple[list[dict[str, Any]], int, int, int]:
    page = history.read_entry_page(ordinal, start=start, end=end, reverse=reverse,
                                   max_records=max_records, max_bytes=max_bytes,
                                   allow_oversized=allow_oversized)
    if not page.entries:
        return [], start, start, 0
    return (records_from_entries(history, ordinal, page.entries), page.entries[0][0],
            page.entries[-1][0] + 1, page.source_bytes)
