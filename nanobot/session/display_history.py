from __future__ import annotations

import json
import sqlite3
from collections.abc import Generator, Iterator, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from functools import cached_property
from pathlib import Path
from typing import Any, cast

from nanobot.session.history_graph import encode_graph_fields, graph_size_adjustment
from nanobot.session.sqlite_archive import decode_object

MAX_HISTORY_FACT_BYTES = 8 * 1024 * 1024
HISTORY_GENERATION_METADATA_KEY = "_history_generation"


class HistoryKind(StrEnum):
    INPUT = "input"
    ANSWER = "answer"
    ANSWER_SEGMENT = "answer_segment"
    REASONING = "reasoning"
    REASONING_SEGMENT = "reasoning_segment"
    PROGRESS = "progress"
    TOOL_ACTIVITY = "tool_activity"
    FILE_ACTIVITY = "file_activity"
    COMPLETION = "completion"
    FORK_BOUNDARY = "fork_boundary"
    COMPACTION = "compaction"
    MODEL_REQUEST = "model_request"
    # Only old transcripts can contain unfinished transport fragments.
    ANSWER_FRAGMENT = "answer_fragment"
    REASONING_FRAGMENT = "reasoning_fragment"


@dataclass(frozen=True)
class HistoryFact:
    kind: HistoryKind
    content: Mapping[str, Any] = field(default_factory=lambda: cast(dict[str, Any], {}))
    turn_id: str | None = None
    phase: str | None = None
    sequence: int | None = None
    created_at_ms: int = 0

    def encode(self) -> str:
        content = encode_graph_fields(self.content)
        payload = {
            "kind": self.kind.value, "content": content,
            "turn_id": self.turn_id, "phase": self.phase,
            "sequence": self.sequence, "created_at_ms": self.created_at_ms,
        }
        record = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        stored_bytes = len(record.encode("utf-8"))
        adjustment = graph_size_adjustment(content)
        logical_bytes = stored_bytes + adjustment
        if max(stored_bytes, logical_bytes) > MAX_HISTORY_FACT_BYTES:
            raise ValueError("history fact exceeds the 8 MiB storage limit")
        if adjustment:
            payload["uncompressed_bytes"] = logical_bytes
            record = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            if len(record.encode("utf-8")) > MAX_HISTORY_FACT_BYTES:
                raise ValueError("history fact exceeds the 8 MiB storage limit")
        return record

    @classmethod
    def decode(cls, record: str) -> HistoryFact:
        value = cast(dict[str, Any], json.loads(record))
        return cls(
            HistoryKind(value["kind"]), value["content"], value["turn_id"],
            value["phase"], value["sequence"], value["created_at_ms"],
        )


@dataclass(frozen=True)
class HistoryTurn:
    ordinal: int
    record_count: int
    byte_count: int
    user_count: int


@dataclass(frozen=True)
class HistoryEntryPage:
    entries: list[tuple[int, HistoryFact]]
    source_bytes: int


class HistoryReader:
    """A single-session view valid only inside its owner's read transaction."""

    def __init__(self, db: sqlite3.Connection, key: str, storage_path: Path) -> None:
        self._db = db
        self.key = key
        self.storage_path = storage_path

    # A reader belongs to one transaction snapshot. Page cursors, edit sources and
    # conditional responses can reuse its header, never one from an earlier request.
    @cached_property
    def _versions(self) -> tuple[str, int, int] | None:
        row = self._db.execute(
            """SELECT sessions.generation, sessions.revision, coalesce(history_heads.revision, -1) FROM sessions
               LEFT JOIN history_heads ON history_heads.session_key=sessions.key WHERE sessions.key=?""",
            (self.key,),
        ).fetchone()
        return (str(row[0]), int(row[1]), int(row[2])) if row is not None else None

    @property
    def session_version(self) -> tuple[str, int] | None:
        return (self._versions[0], self._versions[1]) if self._versions is not None else None

    @property
    def revision(self) -> tuple[str, int] | None:
        return (self._versions[0], self._versions[2]) if self._versions is not None else None

    @cached_property
    def turn_count(self) -> int:
        return int(self._db.execute(
            "SELECT coalesce(max(ordinal)+1, 0) FROM history_turns WHERE session_key=?",
            (self.key,),
        ).fetchone()[0])

    def turns(
        self, *, before: int | None = None, after: int = 0, reverse: bool = False,
    ) -> Iterator[HistoryTurn]:
        upper = self.turn_count if before is None else before
        order = "DESC" if reverse else "ASC"
        for row in self._db.execute(
            f"""SELECT ordinal, record_count, byte_count, user_count FROM history_turns
                WHERE session_key=? AND ordinal>=? AND ordinal<? ORDER BY ordinal {order}""",
            (self.key, after, upper),
        ):
            yield HistoryTurn(*row)

    def latest_context_usage(self, generation: str) -> tuple[int, int, bool] | None:
        """Read (tokens, window, estimated) from the latest request or compaction boundary."""
        revision = self.revision
        if revision is None or revision[0] != generation:
            return None
        rows = self._db.execute(
            """SELECT kind, json_extract(record, '$.content.phase'),
                      coalesce(json_extract(record, '$.content.request_usage.context_tokens'),
                               json_extract(record, '$.content.request_usage.prompt_tokens')),
                      json_extract(record, '$.content.context_window_tokens'),
                      json_extract(record, '$.content.context_snapshot.estimated_tokens'),
                      json_extract(record, '$.content.context_snapshot.context_window_tokens')
               FROM decoded_history_entries WHERE session_key=? AND kind IN (?, ?)
               ORDER BY turn_ordinal DESC, position DESC""",
            (self.key, HistoryKind.MODEL_REQUEST, HistoryKind.COMPACTION),
        )
        for kind, phase, tokens, window, estimate, estimate_window in rows:
            if kind == HistoryKind.COMPACTION and phase == "succeeded":
                if isinstance(estimate, int) and estimate >= 0 and isinstance(estimate_window, int) and estimate_window > 0:
                    return estimate, estimate_window, True
                return None
            if isinstance(tokens, int) and tokens >= 0 and isinstance(window, int) and window > 0:
                return tokens, window, False
        return None

    def open_tail_sequences(self) -> dict[str, int]:
        """Last sequence for each identity in an unclosed tail, in first-appearance order."""
        ordinal = self.turn_count - 1
        last = self._db.execute(
            """SELECT kind FROM history_entries WHERE session_key=? AND turn_ordinal=?
               ORDER BY position DESC LIMIT 1""", (self.key, ordinal),
        ).fetchone()
        if last is None or last[0] == HistoryKind.COMPLETION:
            # Do not append over a terminal transcript_incomplete marker.
            return {}
        return {turn_id: sequence for turn_id, sequence in self._db.execute(
            """SELECT json_extract(record, '$.turn_id') AS turn_id,
                      max(coalesce(json_extract(record, '$.sequence'), 0))
               FROM decoded_history_entries WHERE session_key=? AND turn_ordinal=?
               GROUP BY turn_id ORDER BY min(position)""", (self.key, ordinal),
        ) if turn_id}

    def read_entry_page(
        self, ordinal: int, *, start: int, end: int, reverse: bool,
        max_records: int, max_bytes: int, allow_oversized: bool = False,
    ) -> HistoryEntryPage:
        """Read a contiguous range, budgeting encoded and expanded source bytes."""
        order = "DESC" if reverse else "ASC"
        sizes = self._db.execute(
            f"""SELECT position, max(length(CAST(record AS BLOB)),
                                    coalesce(json_extract(record, '$.uncompressed_bytes'), 0))
                FROM history_entries WHERE session_key=? AND turn_ordinal=?
                AND position>=? AND position<? ORDER BY position {order} LIMIT ?""",
            (self.key, ordinal, start, end, max_records),
        )
        positions: list[int] = []
        used = 0
        for position, size in sizes:
            # A single persisted fact can exceed a configured page budget. It
            # must still be returned to make progress; storage caps each fact.
            if used + size > max_bytes and (positions or not allow_oversized):
                break
            positions.append(position)
            used += size
            if used >= max_bytes:
                break
        if not positions:
            return HistoryEntryPage([], 0)
        first, last = min(positions), max(positions) + 1
        entries = [(row[0], HistoryFact.decode(row[1])) for row in self._db.execute(
            """SELECT position, record FROM decoded_history_entries WHERE session_key=? AND turn_ordinal=?
               AND position>=? AND position<? ORDER BY position""",
            (self.key, ordinal, first, last),
        )]
        return HistoryEntryPage(entries, used)

    def user_count_before(self, ordinal: int, position: int = 0) -> int:
        earlier = int(self._db.execute(
            "SELECT coalesce(sum(user_count), 0) FROM history_turns WHERE session_key=? AND ordinal<?",
            (self.key, ordinal),
        ).fetchone()[0])
        if not position:
            return earlier
        within_turn = self._db.execute(
            """SELECT count(*) FROM history_entries WHERE session_key=? AND turn_ordinal=?
               AND position<? AND kind=?""",
            (self.key, ordinal, position, HistoryKind.INPUT),
        ).fetchone()[0]
        return earlier + int(within_turn)

    def read_turns_entries_batch(
        self, start_ordinal: int, end_ordinal: int,
    ) -> dict[int, list[tuple[int, HistoryFact, int]]]:
        """Batch-read all decoded entries and byte sizes for [start_ordinal, end_ordinal) in one query."""
        by_turn: dict[int, list[tuple[int, HistoryFact, int]]] = {}
        for ordinal, position, raw, size in self._db.execute(
            """SELECT turn_ordinal, position, record,
                      max(length(CAST(record AS BLOB)),
                          coalesce(json_extract(record, '$.uncompressed_bytes'), 0))
               FROM decoded_history_entries
               WHERE session_key=? AND turn_ordinal>=? AND turn_ordinal<?
               ORDER BY turn_ordinal, position""",
            (self.key, start_ordinal, end_ordinal),
        ):
            by_turn.setdefault(ordinal, []).append((position, HistoryFact.decode(raw), int(size)))
        return by_turn

    def has_input(self, input_id: str) -> bool:
        return self._db.execute(
            """SELECT 1 FROM history_entries WHERE session_key=? AND kind='input'
               AND json_extract(record, '$.content.input_id')=?""",
            (self.key, input_id),
        ).fetchone() is not None

    def has_all_inputs(self, input_ids: set[str] | frozenset[str]) -> bool:
        if not input_ids:
            return True
        if len(input_ids) == 1:
            return self.has_input(next(iter(input_ids)))
        found = int(self._db.execute(
            """SELECT count(DISTINCT json_extract(record, '$.content.input_id'))
               FROM history_entries
               WHERE session_key=? AND kind='input'
                 AND json_extract(record, '$.content.input_id') IN (SELECT value FROM json_each(?))""",
            (self.key, json.dumps(list(input_ids), ensure_ascii=False)),
        ).fetchone()[0])
        return found >= len(input_ids)

    def has_missing_input_references(self, ordinal: int) -> bool:
        """Detect backfill across page boundaries without loading answer bodies."""
        return self._db.execute(
            """SELECT 1 FROM decoded_history_entries AS answer,
                          json_each(answer.record, '$.content.response_input_ids') AS reference
               WHERE answer.session_key=? AND answer.turn_ordinal=? AND answer.kind IN (?, ?, ?)
               AND reference.type='text' AND reference.value!=''
               AND NOT EXISTS (
                   SELECT 1 FROM history_entries AS input WHERE input.session_key=answer.session_key
                   AND input.kind=? AND json_extract(input.record, '$.content.input_id')=reference.value
               ) LIMIT 1""",
            (self.key, ordinal, HistoryKind.ANSWER, HistoryKind.ANSWER_SEGMENT,
             HistoryKind.ANSWER_FRAGMENT, HistoryKind.INPUT),
        ).fetchone() is not None

    def unique_user_position(self, ordinal: int) -> int | None:
        positions = self._db.execute(
            """SELECT position FROM history_entries WHERE session_key=? AND turn_ordinal=?
               AND kind=? ORDER BY position LIMIT 2""",
            (self.key, ordinal, HistoryKind.INPUT),
        ).fetchall()
        return int(positions[0][0]) if len(positions) == 1 else None

    def incomplete_completion_marker(self, ordinal: int, position: int) -> bool:
        """Inspect the terminal marker without decoding the full fact."""
        row = self._db.execute(
            """SELECT json_type(record, '$.content.transcript_incomplete')
               FROM history_entries WHERE session_key=? AND turn_ordinal=? AND position=? AND kind=?""",
            (self.key, ordinal, position, HistoryKind.COMPLETION),
        ).fetchone()
        return bool(row and row[0] == "true")

    def has_navigation_answer(self, ordinal: int) -> bool:
        return self._db.execute(
            """SELECT 1 FROM history_entries WHERE session_key=? AND turn_ordinal=?
               AND kind IN (?, ?, ?) LIMIT 1""",
            (self.key, ordinal, HistoryKind.ANSWER, HistoryKind.ANSWER_SEGMENT, HistoryKind.ANSWER_FRAGMENT),
        ).fetchone() is not None

    def recent_context_facts(self) -> Iterator[HistoryFact]:
        """Stream potential graph checkpoints and reads, newest first until restore stops."""
        # Project rather than filter: sqlite3 steps to the next row before yielding,
        # which must not scan past the latest checkpoint to find an older match.
        for row in self._db.execute(
            """SELECT CASE WHEN kind IN (?, ?) OR json_type(record, '$.content.tool_events')='array'
                           THEN record END FROM decoded_history_entries WHERE session_key=?
               ORDER BY turn_ordinal DESC, position DESC""",
            (HistoryKind.MODEL_REQUEST, HistoryKind.COMPACTION, self.key),
        ):
            if row[0] is not None:
                yield HistoryFact.decode(row[0])

    def inputs_by_id(self, input_id: str | None) -> Iterator[tuple[int, int, HistoryFact]]:
        """Use history_input_identity; NULL selects only legacy inputs with no stored ID."""
        for ordinal, position, record in self._db.execute(
            """SELECT turn_ordinal, position, record FROM decoded_history_entries WHERE session_key=?
               AND kind='input' AND json_extract(header, '$.content.input_id') IS ?""", (self.key, input_id),
        ):
            yield ordinal, position, HistoryFact.decode(record)

    def answers_may_be_recovered(self, ordinal: int) -> bool:
        """A replay of this incomplete turn may withdraw every stored answer."""
        return self._db.execute(
            """SELECT 1 FROM history_turns AS t JOIN history_entries AS e
               ON e.session_key=t.session_key AND e.turn_ordinal=t.ordinal AND e.position=t.record_count-1
               WHERE t.session_key=? AND t.ordinal=? AND t.user_count<=1 AND e.kind='completion'
               AND json_type(e.record, '$.content.transcript_incomplete')='true'
               AND EXISTS (SELECT 1 FROM messages WHERE session_key=t.session_key)""", (self.key, ordinal),
        ).fetchone() is not None

    def canonical_messages(
        self, *, before: tuple[int, int] | None = None, limit: int = -1,
    ) -> Generator[tuple[int, int, dict[str, Any]]]:
        """Seek by storage position, but expose replay indices even when positions are sparse."""
        if before is None:
            index = self._db.execute("SELECT count(*) FROM messages WHERE session_key=?", (self.key,)).fetchone()[0]
            rows = self._db.execute(
                "SELECT position, record FROM messages WHERE session_key=? ORDER BY position DESC LIMIT ?",
                (self.key, limit),
            )
        else:
            index, position = before
            rows = self._db.execute(
                "SELECT position, record FROM messages WHERE session_key=? AND position<? ORDER BY position DESC LIMIT ?",
                (self.key, position, limit),
            )
        try:
            for position, record in rows:
                index -= 1
                yield index, position, decode_object(record)
        finally:
            rows.close()

    def message_bodies(self, before: tuple[int, int], limit: int) -> Iterator[tuple[int, int, HistoryFact]]:
        """Seek past trace records without decoding them (including compressed archives)."""
        for ordinal, position, record in self._db.execute(
            """SELECT turn_ordinal, position, record FROM decoded_history_entries WHERE session_key=?
               AND kind IN ('input','answer','answer_segment') AND (turn_ordinal,position)<(?,?)
               ORDER BY turn_ordinal DESC, position DESC LIMIT ?""", (self.key, *before, limit),
        ):
            yield ordinal, position, HistoryFact.decode(record)

    def navigation(self) -> Iterator[tuple[int, int, HistoryFact]]:
        """Read input/answer records only, never file diffs or tool result bodies."""
        kinds = (HistoryKind.INPUT, HistoryKind.ANSWER, HistoryKind.ANSWER_SEGMENT,
                 HistoryKind.ANSWER_FRAGMENT, HistoryKind.COMPLETION)
        for row in self._db.execute(
            """SELECT turn_ordinal, position, record FROM decoded_history_entries
               WHERE session_key=? AND kind IN (?, ?, ?, ?, ?) ORDER BY turn_ordinal, position""",
            (self.key, *kinds),
        ):
            yield int(row[0]), int(row[1]), HistoryFact.decode(row[2])

    def all_facts(self) -> list[HistoryFact]:
        return [HistoryFact.decode(row[0]) for row in self._db.execute(
            "SELECT record FROM decoded_history_entries WHERE session_key=? ORDER BY turn_ordinal, position",
            (self.key,),
        )]
