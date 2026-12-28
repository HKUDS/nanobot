import json
import logging
import threading
from datetime import datetime
from pathlib import Path

import pytest
from loguru import logger as loguru_logger

from nanobot.agent.memory import _HISTORY_ENTRY_HARD_CAP, MemoryStore
from nanobot.utils.gitstore import GitStore
from nanobot.utils.helpers import sync_workspace_templates


def _store(tmp_path: Path, name: str, **kwargs) -> MemoryStore:
    case_dir = tmp_path / name
    case_dir.mkdir(parents=True, exist_ok=True)
    return MemoryStore(case_dir, **kwargs)


class TestMemoryStoreBasicIO:
    def test_memory_io(self, tmp_path):
        store = _store(tmp_path, "basic_io")

        assert store.read_memory() == ""
        store.write_memory("hello")
        assert store.read_memory() == "hello"


class TestHistoryWithCursor:
    def test_append_sanitize_and_read_unprocessed_filtering(self, tmp_path):
        s1 = _store(tmp_path, "cursor_basic")
        assert s1.append_history("event 1") == 1
        assert json.loads(s1.read_file(s1.history_file))["cursor"] == 1
        assert s1.append_history("event 2") == 2
        assert s1.append_history("event 3") == 3
        assert len(s1.read_unprocessed_history(since_cursor=0)) == 3

        s_key = _store(tmp_path, "session_key")
        s_key.append_history("event 1", session_key="telegram:chat-1")
        assert json.loads(s_key.read_file(s_key.history_file))["session_key"] == "telegram:chat-1"

        for idx, (input_text, expected_content) in enumerate([
            ("<think>reasoning</think>final answer", "final answer"),
            ("<think>nothing user-facing</think>", ""),
            ("<channel|>", ""),
        ]):
            s = _store(tmp_path, f"sanitize_{idx}")
            cursor = s.append_history(input_text)
            data = json.loads(s.read_file(s.history_file))
            assert data["cursor"] == cursor
            assert data["content"] == expected_content

        s_nocursor = _store(tmp_path, "no_cursor")
        s_nocursor.history_file.write_text(
            '{"timestamp": "2026-04-01 10:00", "content": "no cursor"}\n'
            '{"cursor": 2, "timestamp": "2026-04-01 10:01", "content": "valid"}\n'
            '{"cursor": 3, "timestamp": "2026-04-01 10:02", "content": "also valid"}\n',
            encoding="utf-8",
        )
        assert [e["cursor"] for e in s_nocursor.read_unprocessed_history(since_cursor=0)] == [2, 3]

        s_malformed = _store(tmp_path, "malformed")
        s_malformed.history_file.write_text(
            '{"cursor": 1, "timestamp": "2026-04-01 10:00", "content": "valid"}\n'
            '{"cursor": 2, "timestamp": "2026-04-01 10:01"}\n'
            '{"cursor": 3, "content": "missing timestamp"}\n'
            '{"cursor": 4, "timestamp": "2026-04-01 10:03", "content": 123}\n'
            '{"cursor": 5, "timestamp": "2026-04-01 10:04", "content": "bad session", "session_key": 42}\n'
            '{"cursor": 6, "timestamp": "2026-04-01 10:05", "content": "also valid", "session_key": "telegram:chat-1"}\n',
            encoding="utf-8",
        )
        entries = s_malformed.read_unprocessed_history(since_cursor=0)
        assert [e["cursor"] for e in entries] == [1, 6]
        assert [e["content"] for e in entries] == ["valid", "also valid"]

        s_fallback = _store(tmp_path, "fallback_cursor")
        s_fallback.history_file.write_text(
            '{"timestamp": "2026-04-01 10:01", "content": "no cursor"}\n',
            encoding="utf-8",
        )
        s_fallback._cursor_file.unlink(missing_ok=True)
        assert s_fallback.append_history("new event") == 1

        s_nondict = _store(tmp_path, "non_dict")
        s_nondict.history_file.parent.mkdir(parents=True, exist_ok=True)
        s_nondict.history_file.write_text(
            "\n".join([
                "null",
                "[1, 2]",
                "true",
                json.dumps({
                    "cursor": 1,
                    "timestamp": "2026-01-01T00:00:00",
                    "content": "kept",
                    "session_key": "cli:t",
                }),
                "",
            ]),
            encoding="utf-8",
        )
        assert s_nondict.read_unprocessed_history(since_cursor=0) == [{
            "cursor": 1,
            "timestamp": "2026-01-01T00:00:00",
            "content": "kept",
            "session_key": "cli:t",
        }]
        assert s_nondict.append_history("next", session_key="cli:t") == 2

    def test_concurrent_writes_compaction_and_atomic_write_cleanup(self, tmp_path, monkeypatch):
        s_conc = _store(tmp_path, "concurrent")
        writers = 16
        start = threading.Barrier(writers)
        cursors: list[int] = []
        lock = threading.Lock()

        def worker(i):
            start.wait()
            c = s_conc.append_history(f"event {i}")
            with lock:
                cursors.append(c)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(writers)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert len(cursors) == writers
        assert len(set(cursors)) == writers, f"duplicate cursors: {sorted(cursors)}"
        assert sorted(cursors) == list(range(1, writers + 1))
        persisted = s_conc.read_unprocessed_history(since_cursor=0)
        assert sorted(e["cursor"] for e in persisted) == list(range(1, writers + 1))

        s_drop = _store(tmp_path, "compact_drop", max_history_entries=2)
        for i in range(1, 6):
            s_drop.append_history(f"event {i}")
        s_drop.set_last_dream_cursor(5)
        s_drop.compact_history()
        kept = s_drop.read_unprocessed_history(since_cursor=0)
        assert len(kept) == 2 and kept[0]["cursor"] in {4, 5}

        s_preserve = _store(tmp_path, "compact_preserve", max_history_entries=50)
        for index in range(1, 101):
            s_preserve.append_history(f"event {index}")
        s_preserve.set_last_dream_cursor(20)
        s_preserve.compact_history()
        assert [e["cursor"] for e in s_preserve.read_unprocessed_history(since_cursor=0)] == list(range(21, 101))

        s_err = _store(tmp_path, "write_err")
        s_err.append_history("event 1")
        entries = s_err.read_unprocessed_history(since_cursor=0)

        def failing_replace(*args, **kwargs):
            raise RuntimeError("Simulated failure")

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.utils.atomic_file.replace_atomic", failing_replace)
            with pytest.raises(RuntimeError):
                s_err._write_entries(entries)
        assert list(s_err.history_file.parent.glob("*.tmp")) == []
        assert s_err.history_file.exists()


class TestAppendHistoryHardCap:
    def test_hard_cap_truncation_warning_and_custom_limits(self, tmp_path, monkeypatch):
        s_norm = _store(tmp_path, "normal")
        s_norm.append_history("normal short entry")
        assert s_norm.read_unprocessed_history(since_cursor=0)[0]["content"] == "normal short entry"

        s_custom = _store(tmp_path, "custom")
        s_custom.append_history("a" * 500, max_chars=100)
        assert len(s_custom.read_unprocessed_history(since_cursor=0)[0]["content"]) <= 150

        s_huge = _store(tmp_path, "huge")
        records: list[str] = []
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.agent.memory.logger.warning",
                lambda message, *args: records.append(message.format(*args)),
            )
            huge = "x" * (_HISTORY_ENTRY_HARD_CAP + 10_000)
            s_huge.append_history(huge)
            s_huge.append_history(huge)
            s_huge.append_history(huge)

        entry = s_huge.read_unprocessed_history(since_cursor=0)[0]
        assert len(entry["content"]) <= _HISTORY_ENTRY_HARD_CAP + 50
        oversize_warnings = [r for r in records if "exceeds" in r and "chars" in r]
        assert len(oversize_warnings) == 1


class TestDreamCursor:
    def test_dream_and_latest_cursor_persistence_and_git_revert(self, tmp_path):
        s = _store(tmp_path, "empty")
        assert s.get_last_dream_cursor() == 0
        assert s.get_latest_cursor() == 0
        s.history_file.write_text("", encoding="utf-8")
        assert s.get_latest_cursor() == 0

        s.append_history("event 1")
        s.append_history("event 2")
        assert s.get_latest_cursor() == max(s._next_cursor() - 1, 0)
        s.append_history("event 3")
        assert s.get_latest_cursor() == 3

        s.set_last_dream_cursor(5)
        assert s.get_last_dream_cursor() == 5
        s.set_last_dream_cursor(3)
        assert MemoryStore(s.workspace).get_last_dream_cursor() == 3

        for existing_repo in (False, True):
            ws = tmp_path / f"git_revert_{existing_repo}"
            ws.mkdir()
            store = MemoryStore(ws)
            store.write_memory("before")
            store.set_last_dream_cursor(1)
            if existing_repo:
                old_git = GitStore(ws, tracked_files=["memory/MEMORY.md"], tracked_dirs=["memory/wiki"])
                assert old_git.init()
                assert store.git.auto_commit("dream: save first cursor checkpoint")
            else:
                sync_workspace_templates(ws, silent=True)

            store.write_memory("after")
            store.set_last_dream_cursor(2)
            dream_sha = store.git.auto_commit("dream: update")
            assert dream_sha is not None
            store.set_last_dream_cursor(3)

            restore_sha = store.git.revert(dream_sha)
            assert restore_sha is not None
            assert store.read_memory() == "before"
            assert store.get_last_dream_cursor() == 1


class TestLegacyHistoryMigration:
    def test_legacy_history_md_migration_variants(self, tmp_path):
        d1 = tmp_path / "partial"
        (d1 / "memory").mkdir(parents=True)
        legacy1 = d1 / "memory" / "HISTORY.md"
        content1 = (
            "[2026-04-01 10:00] User prefers dark mode.\n\n"
            "[2026-04-01 10:05] [RAW] 2 messages\n"
            "[2026-04-01 10:04] USER: hello\n"
            "[2026-04-01 10:04] ASSISTANT: hi\n\n"
            "Legacy chunk without timestamp.\n"
            "Keep whatever content we can recover.\n"
        )
        legacy1.write_text(content1, encoding="utf-8")
        s1 = MemoryStore(d1)
        fallback_ts1 = datetime.fromtimestamp((d1 / "memory" / "HISTORY.md.bak").stat().st_mtime).strftime("%Y-%m-%d %H:%M")
        e1 = s1.read_unprocessed_history(since_cursor=0)
        assert [e["cursor"] for e in e1] == [1, 2, 3]
        assert e1[0]["timestamp"] == "2026-04-01 10:00" and e1[0]["content"] == "User prefers dark mode."
        assert e1[1]["timestamp"] == "2026-04-01 10:05"
        assert e1[1]["content"].startswith("[RAW] 2 messages") and "USER: hello" in e1[1]["content"]
        assert e1[2]["timestamp"] == fallback_ts1 and e1[2]["content"].startswith("Legacy chunk without timestamp.")
        assert s1.read_file(s1._cursor_file).strip() == "3"
        assert s1.read_file(s1._dream_cursor_file).strip() == "3"
        assert not legacy1.exists()
        assert (d1 / "memory" / "HISTORY.md.bak").read_text(encoding="utf-8") == content1

        d2 = tmp_path / "consecutive"
        (d2 / "memory").mkdir(parents=True)
        (d2 / "memory" / "HISTORY.md").write_text(
            "[2026-04-01 10:00] First event.\n"
            "[2026-04-01 10:01] Second event.\n"
            "[2026-04-01 10:02] Third event.\n",
            encoding="utf-8",
        )
        e2 = MemoryStore(d2).read_unprocessed_history(since_cursor=0)
        assert [e["content"] for e in e2] == ["First event.", "Second event.", "Third event."]

        d3 = tmp_path / "raw_split"
        (d3 / "memory").mkdir(parents=True)
        (d3 / "memory" / "HISTORY.md").write_text(
            "[2026-04-01 10:05] [RAW] 2 messages\n"
            "[2026-04-01 10:04] USER: hello\n"
            "[2026-04-01 10:04] ASSISTANT: hi\n"
            "[2026-04-01 10:06] Normal event after raw block.\n",
            encoding="utf-8",
        )
        e3 = MemoryStore(d3).read_unprocessed_history(since_cursor=0)
        assert len(e3) == 2
        assert e3[0]["content"].startswith("[RAW] 2 messages") and "USER: hello" in e3[0]["content"]
        assert e3[1]["content"] == "Normal event after raw block."

        d4 = tmp_path / "nonstandard"
        (d4 / "memory").mkdir(parents=True)
        (d4 / "memory" / "HISTORY.md").write_text(
            "[2026-03-25–2026-04-02] Multi-day summary.\n[2026-03-26/27] Cross-day summary.\n",
            encoding="utf-8",
        )
        s4 = MemoryStore(d4)
        fallback_ts4 = datetime.fromtimestamp((d4 / "memory" / "HISTORY.md.bak").stat().st_mtime).strftime("%Y-%m-%d %H:%M")
        e4 = s4.read_unprocessed_history(since_cursor=0)
        assert len(e4) == 2
        assert e4[0]["timestamp"] == fallback_ts4 and e4[0]["content"] == "[2026-03-25–2026-04-02] Multi-day summary."
        assert e4[1]["timestamp"] == fallback_ts4 and e4[1]["content"] == "[2026-03-26/27] Cross-day summary."

        d5 = tmp_path / "existing_jsonl"
        (d5 / "memory").mkdir(parents=True)
        (d5 / "memory" / "history.jsonl").write_text(
            '{"cursor": 7, "timestamp": "2026-04-01 12:00", "content": "existing"}\n',
            encoding="utf-8",
        )
        legacy5 = d5 / "memory" / "HISTORY.md"
        legacy5.write_text("[2026-04-01 10:00] legacy\n\n", encoding="utf-8")
        e5 = MemoryStore(d5).read_unprocessed_history(since_cursor=0)
        assert len(e5) == 1 and e5[0]["cursor"] == 7 and e5[0]["content"] == "existing"
        assert legacy5.exists() and not (d5 / "memory" / "HISTORY.md.bak").exists()

        d6 = tmp_path / "empty_jsonl"
        (d6 / "memory").mkdir(parents=True)
        (d6 / "memory" / "history.jsonl").write_text("", encoding="utf-8")
        legacy6 = d6 / "memory" / "HISTORY.md"
        legacy6.write_text("[2026-04-01 10:00] legacy\n\n", encoding="utf-8")
        e6 = MemoryStore(d6).read_unprocessed_history(since_cursor=0)
        assert len(e6) == 1 and e6[0]["cursor"] == 1 and e6[0]["timestamp"] == "2026-04-01 10:00"
        assert e6[0]["content"] == "legacy"
        assert not legacy6.exists() and (d6 / "memory" / "HISTORY.md.bak").exists()

        d7 = tmp_path / "invalid_utf8"
        (d7 / "memory").mkdir(parents=True)
        (d7 / "memory" / "HISTORY.md").write_bytes(
            b"[2026-04-01 10:00] Broken \xff data still needs migration.\n\n"
        )
        e7 = MemoryStore(d7).read_unprocessed_history(since_cursor=0)
        assert len(e7) == 1 and e7[0]["timestamp"] == "2026-04-01 10:00"
        assert "Broken" in e7[0]["content"] and "migration." in e7[0]["content"]


class TestNextCursorRecovery:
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

        bad_file = _store(tmp_path, "string_cursor_file")
        bad_file._cursor_file.write_text("not_a_number", encoding="utf-8")
        bad_file.history_file.write_text(valid_entry, encoding="utf-8")
        assert bad_file.append_history("after bad cursor file") == 11

        stale = _store(tmp_path, "stale_cursor_file")
        stale.history_file.write_text(valid_entry, encoding="utf-8")
        stale._cursor_file.write_text("2", encoding="utf-8")
        assert stale.append_history("after stale cursor file") == 11
        assert [e["cursor"] for e in stale.read_unprocessed_history(since_cursor=0)] == [10, 11]

        compacted = _store(tmp_path, "compacted_cursor_file")
        compacted.history_file.write_text(valid_entry, encoding="utf-8")
        compacted._cursor_file.write_text("100", encoding="utf-8")
        assert compacted.append_history("after compacted history") == 101

        negative = _store(tmp_path, "negative_cursor_file")
        negative._cursor_file.write_text("-5", encoding="utf-8")
        assert negative.append_history("after negative cursor file") == 1


class TestReadUnprocessedWithCorruption:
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

    def test_invalid_utf8_bytes_do_not_block_reads_appends_or_compaction(self, tmp_path):
        store = _store(tmp_path, "invalid_utf8_mid", max_history_entries=2)
        store.history_file.write_bytes(
            '{"cursor": 1, "timestamp": "2026-12-26 10:00", "content": "用户喜欢深色模式"}\n'.encode("utf-8")
            + b'{"cursor": 2, "timestamp": "2026-12-26 10:01", "content": "caf\xe9"}\n'
            + b'{"cursor": 3, "timestamp": "2026-12-26 10:02", "content": "\xe5\x86\x85\xe5\xae\xb9\xe5\x86\n'
            + '{"cursor": 4, "timestamp": "2026-12-26 10:03", "content": "项目全部完成"}\n'.encode("utf-8")
        )
        store._cursor_file.unlink(missing_ok=True)

        entries = store.read_unprocessed_history(since_cursor=0)
        assert [e["cursor"] for e in entries] == [1, 2, 4]
        assert entries[0]["content"] == "用户喜欢深色模式"
        assert entries[1]["content"] == "caf\ufffd"
        assert entries[2]["content"] == "项目全部完成"

        assert store.append_history("after mid corruption") == 5

        store.set_last_dream_cursor(5)
        store.compact_history()
        rewritten = store.history_file.read_text(encoding="utf-8")
        assert [json.loads(line)["cursor"] for line in rewritten.splitlines()] == [4, 5]

        tail_store = _store(tmp_path, "invalid_utf8_tail")
        tail_store.history_file.write_bytes(
            '{"cursor": 1, "timestamp": "2026-12-26 10:00", "content": "first"}\n'.encode("utf-8")
            + b'{"cursor": 2, "timestamp": "2026-12-26 10:01", "content": "truncated\xe5\x86'
        )
        tail_store._cursor_file.unlink(missing_ok=True)
        assert tail_store.append_history("recovered tail") == 2
        assert [e["cursor"] for e in tail_store.read_unprocessed_history(since_cursor=0)] == [1, 2]

        tail_valid_json = _store(tmp_path, "invalid_utf8_tail_valid_json")
        tail_valid_json.history_file.write_bytes(
            '{"cursor": 1, "timestamp": "2026-12-26 10:00", "content": "first"}\n'.encode("utf-8")
            + b'{"cursor": 9, "timestamp": "2026-12-26 10:01", "content": "caf\xe9"}\n'
        )
        tail_valid_json._cursor_file.unlink(missing_ok=True)
        assert tail_valid_json.append_history("after tail entry") == 10

        out_of_order = _store(tmp_path, "out_of_order_invalid_tail")
        out_of_order.history_file.write_bytes(
            '{"cursor": 1, "timestamp": "2026-12-26 10:00", "content": "first"}\n'.encode("utf-8")
            + '{"cursor": 3, "timestamp": "2026-12-26 10:01", "content": "third"}\n'.encode("utf-8")
            + b'{"cursor": 2, "timestamp": "2026-12-26 10:02", "content": "caf\xe9"}\n'
        )
        out_of_order._cursor_file.unlink(missing_ok=True)
        assert out_of_order.append_history("after out-of-order tail") == 4
        assert [e["cursor"] for e in out_of_order.read_unprocessed_history(since_cursor=0)] == [
            1, 3, 2, 4,
        ]


class TestCursorValidationInvariant:
    def test_cursor_validation_max_recovery_and_single_warning(self, tmp_path, caplog):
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

        neg_store = _store(tmp_path, "negative_history")
        neg_store.history_file.write_text(
            '{"cursor": -5, "timestamp": "2026-04-01 10:00", "content": "negative"}\n',
            encoding="utf-8",
        )
        neg_store._cursor_file.unlink(missing_ok=True)
        assert neg_store.append_history("next") == 1
        assert [e["cursor"] for e in neg_store.read_unprocessed_history(since_cursor=0)] == [1]

        max_store = _store(tmp_path, "max_cursor")
        max_store.history_file.write_text(
            '{"cursor": 100, "timestamp": "2026-04-01 10:00", "content": "high"}\n'
            '{"cursor": 5,   "timestamp": "2026-04-01 10:01", "content": "out of order"}\n'
            '{"cursor": "poison", "timestamp": "2026-04-01 10:02", "content": "tail corrupt"}\n',
            encoding="utf-8",
        )
        max_store._cursor_file.unlink(missing_ok=True)
        assert max_store.append_history("safe next") == 101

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
