"""Regression tests for cursor recovery after non-integer cursor corruption.

Root cause: cron jobs and other callers occasionally wrote string cursors to
history.jsonl (e.g. ``"cursor": "abc"``).  The original ``_next_cursor`` and
``read_unprocessed_history`` assumed integer cursors and crashed with
``TypeError`` / ``ValueError``, blocking all subsequent history appends.
"""

import logging

from loguru import logger as loguru_logger

from nanobot.agent.memory import MemoryStore


def _store(tmp_path, name: str) -> MemoryStore:
    case_dir = tmp_path / name
    case_dir.mkdir(parents=True, exist_ok=True)
    return MemoryStore(case_dir)


class TestNextCursorRecovery:
    """``_next_cursor`` must recover a valid int even when the last entry's
    cursor is corrupted (non-int)."""

    def test_corrupted_history_cursors_recover_safely(self, tmp_path):
        cases = [
            (
                "string_tail",
                '{"cursor": 5, "timestamp": "2026-04-01 10:00", "content": "good"}\n'
                '{"cursor": 6, "timestamp": "2026-04-01 10:01", "content": "also good"}\n'
                '{"cursor": "bad", "timestamp": "2026-04-01 10:02", "content": "corrupted"}\n',
                "recovered event",
                7,
            ),
            (
                "all_corrupted",
                '{"cursor": "a", "timestamp": "2026-04-01 10:00", "content": "bad1"}\n'
                '{"cursor": "b", "timestamp": "2026-04-01 10:01", "content": "bad2"}\n',
                "fresh start",
                1,
            ),
            (
                "non_int_types",
                '{"cursor": 3, "timestamp": "2026-04-01 10:00", "content": "valid"}\n'
                '{"cursor": 3.5, "timestamp": "2026-04-01 10:01", "content": "float"}\n'
                '{"cursor": null, "timestamp": "2026-04-01 10:02", "content": "null"}\n'
                '{"cursor": [1,2], "timestamp": "2026-04-01 10:03", "content": "list"}\n',
                "handles weird types",
                4,
            ),
        ]
        for name, history, event_text, expected in cases:
            store = _store(tmp_path, name)
            store.history_file.write_text(history, encoding="utf-8")
            store._cursor_file.unlink(missing_ok=True)
            assert store.append_history(event_text) == expected, name

    def test_cursor_file_recovery_staleness_and_compaction(self, tmp_path):
        valid_entry = '{"cursor": 10, "timestamp": "2026-04-01 10:00", "content": "valid"}\n'

        # Corrupted string cursor file falls back to history scan
        bad_file = _store(tmp_path, "string_cursor_file")
        bad_file._cursor_file.write_text("not_a_number", encoding="utf-8")
        bad_file.history_file.write_text(valid_entry, encoding="utf-8")
        assert bad_file.append_history("after bad cursor file") == 11

        # Stale cursor file does not reuse an existing history cursor
        stale = _store(tmp_path, "stale_cursor_file")
        stale.history_file.write_text(valid_entry, encoding="utf-8")
        stale._cursor_file.write_text("2", encoding="utf-8")
        assert stale.append_history("after stale cursor file") == 11
        assert [e["cursor"] for e in stale.read_unprocessed_history(since_cursor=0)] == [10, 11]

        # Ahead cursor file stays ahead after history compaction
        compacted = _store(tmp_path, "compacted_cursor_file")
        compacted.history_file.write_text(valid_entry, encoding="utf-8")
        compacted._cursor_file.write_text("100", encoding="utf-8")
        assert compacted.append_history("after compacted history") == 101

        # Negative cursor file content falls back to 1
        negative = _store(tmp_path, "negative_cursor_file")
        negative._cursor_file.write_text("-5", encoding="utf-8")
        assert negative.append_history("after negative cursor file") == 1


class TestReadUnprocessedWithCorruption:
    """``read_unprocessed_history`` must skip entries with invalid cursors
    instead of crashing on comparison."""

    def test_read_unprocessed_with_valid_and_corrupted_entries(self, tmp_path):
        corrupted = _store(tmp_path, "mixed_corruption")
        corrupted.history_file.write_text(
            '{"cursor": "x", "timestamp": "2026-04-01 10:00", "content": "bad"}\n'
            '{"cursor": 2, "timestamp": "2026-04-01 10:01", "content": "good2"}\n'
            '{"cursor": null, "timestamp": "2026-04-01 10:02", "content": "also bad"}\n'
            '{"cursor": 4, "timestamp": "2026-04-01 10:03", "content": "good4"}\n',
            encoding="utf-8",
        )
        assert [e["cursor"] for e in corrupted.read_unprocessed_history(since_cursor=0)] == [2, 4]

        valid = _store(tmp_path, "all_valid")
        valid.append_history("event 1")
        valid.append_history("event 2")
        valid.append_history("event 3")
        entries = valid.read_unprocessed_history(since_cursor=1)
        assert len(entries) == 2
        assert entries[0]["cursor"] == 2
        assert entries[1]["cursor"] == 3


class TestCursorValidationInvariant:
    """First-principles checks: the cursor validity rules and the
    observability we layer on top of them."""

    def test_cursor_validation_max_recovery_and_single_warning(self, tmp_path, caplog):
        # Bool and negative cursors are rejected; non-negative ints accepted
        assert MemoryStore._valid_cursor(True) is None
        assert MemoryStore._valid_cursor(False) is None
        assert MemoryStore._valid_cursor(-1) is None
        assert MemoryStore._valid_cursor(5) == 5
        assert MemoryStore._valid_cursor(0) == 0

        bool_store = _store(tmp_path, "bool_cursor")
        bool_store.history_file.write_text(
            '{"cursor": 4, "timestamp": "2026-04-01 10:00", "content": "real"}\n'
            '{"cursor": true, "timestamp": "2026-04-01 10:01", "content": "bool"}\n',
            encoding="utf-8",
        )
        bool_store._cursor_file.unlink(missing_ok=True)
        assert bool_store.append_history("next") == 5
        assert [e["cursor"] for e in bool_store.read_unprocessed_history(since_cursor=0)] == [4, 5]

        # Negative history cursor is rejected
        neg_store = _store(tmp_path, "negative_history")
        neg_store.history_file.write_text(
            '{"cursor": -5, "timestamp": "2026-04-01 10:00", "content": "negative"}\n',
            encoding="utf-8",
        )
        neg_store._cursor_file.unlink(missing_ok=True)
        assert neg_store.append_history("next") == 1
        assert [e["cursor"] for e in neg_store.read_unprocessed_history(since_cursor=0)] == [1]

        # Recovery scan returns max(valid cursors) + 1, not just last int seen
        max_store = _store(tmp_path, "max_cursor")
        max_store.history_file.write_text(
            '{"cursor": 100, "timestamp": "2026-04-01 10:00", "content": "high"}\n'
            '{"cursor": 5,   "timestamp": "2026-04-01 10:01", "content": "out of order"}\n'
            '{"cursor": "poison", "timestamp": "2026-04-01 10:02", "content": "tail corrupt"}\n',
            encoding="utf-8",
        )
        max_store._cursor_file.unlink(missing_ok=True)
        assert max_store.append_history("safe next") == 101

        # Observability without spam: corruption is logged exactly once per store instance
        log_store = _store(tmp_path, "single_warning")
        log_store.history_file.write_text(
            '{"cursor": "bad1", "timestamp": "2026-04-01 10:00", "content": "x"}\n'
            '{"cursor": 2, "timestamp": "2026-04-01 10:01", "content": "y"}\n',
            encoding="utf-8",
        )
        log_store._cursor_file.unlink(missing_ok=True)

        caplog.clear()
        handler_id = loguru_logger.add(
            caplog.handler, format="{message}", level="WARNING"
        )
        try:
            with caplog.at_level(logging.WARNING):
                log_store.read_unprocessed_history(since_cursor=0)
                log_store.read_unprocessed_history(since_cursor=0)
                log_store.append_history("another")
        finally:
            loguru_logger.remove(handler_id)

        corruption_warnings = [
            r for r in caplog.records if "invalid cursor" in r.getMessage()
        ]
        assert len(corruption_warnings) == 1, (
            "Expected exactly one corruption warning per store instance; "
            f"got {len(corruption_warnings)}: {[r.getMessage() for r in corruption_warnings]}"
        )
