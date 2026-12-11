import json
import threading
from datetime import datetime
from pathlib import Path

import pytest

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
        # 1. Monotonic cursor allocation, file persistence, and session_key recording
        s1 = _store(tmp_path, "cursor_basic")
        assert s1.append_history("event 1") == 1
        assert json.loads(s1.read_file(s1.history_file))["cursor"] == 1
        assert s1.append_history("event 2") == 2
        assert s1.append_history("event 3") == 3
        assert len(s1.read_unprocessed_history(since_cursor=0)) == 3

        s_key = _store(tmp_path, "session_key")
        s_key.append_history("event 1", session_key="telegram:chat-1")
        assert json.loads(s_key.read_file(s_key.history_file))["session_key"] == "telegram:chat-1"

        # 2. Sanitization strips thinking blocks and pure/malformed leaks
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

        # 3. read_unprocessed_history skips entries without cursor and malformed payloads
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

        # 4. Fallback cursor when last entry lacks cursor and skipping non-dict JSONL lines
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
        # 1. Concurrent append_history allocates unique contiguous cursors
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

        # 2. compact_history drops oldest processed entries while preserving entries after dream cursor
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

        # 3. _write_entries cleans up temporary files on replace failure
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
        # 1. Normal entries unaffected, custom max_chars overrides default
        s_norm = _store(tmp_path, "normal")
        s_norm.append_history("normal short entry")
        assert s_norm.read_unprocessed_history(since_cursor=0)[0]["content"] == "normal short entry"

        s_custom = _store(tmp_path, "custom")
        s_custom.append_history("a" * 500, max_chars=100)
        assert len(s_custom.read_unprocessed_history(since_cursor=0)[0]["content"]) <= 150

        # 2. Oversized entry is truncated and oversize warning emitted once per store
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
        # 1. Initial/empty latest & dream cursor behavior
        s = _store(tmp_path, "empty")
        assert s.get_last_dream_cursor() == 0
        assert s.get_latest_cursor() == 0
        s.history_file.write_text("", encoding="utf-8")
        assert s.get_latest_cursor() == 0

        # 2. Latest cursor tracks last entry and matches _next_cursor() - 1
        s.append_history("event 1")
        s.append_history("event 2")
        assert s.get_latest_cursor() == max(s._next_cursor() - 1, 0)
        s.append_history("event 3")
        assert s.get_latest_cursor() == 3

        # 3. Dream cursor set/get persists across MemoryStore instances
        s.set_last_dream_cursor(5)
        assert s.get_last_dream_cursor() == 5
        s.set_last_dream_cursor(3)
        assert MemoryStore(s.workspace).get_last_dream_cursor() == 3

        # 4. Git restore rolls back dream cursor for both new and existing workspaces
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
        # 1. Full legacy HISTORY.md with partial/un-timestamped chunks, RAW block, and backup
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

        # 2. Consecutive entries without blank lines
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

        # 3. RAW archive stays single entry while following events split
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

        # 4. Nonstandard date headers still start new entries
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

        # 5. Non-empty history.jsonl skips migration; empty history.jsonl allows migration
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

        # 6. Invalid UTF-8 bytes still migrate cleanly
        d7 = tmp_path / "invalid_utf8"
        (d7 / "memory").mkdir(parents=True)
        (d7 / "memory" / "HISTORY.md").write_bytes(
            b"[2026-04-01 10:00] Broken \xff data still needs migration.\n\n"
        )
        e7 = MemoryStore(d7).read_unprocessed_history(since_cursor=0)
        assert len(e7) == 1 and e7[0]["timestamp"] == "2026-04-01 10:00"
        assert "Broken" in e7[0]["content"] and "migration." in e7[0]["content"]


def _make_dir_link(link: Path, target: Path) -> None:
    import os
    import subprocess

    if os.name == "nt":
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            pytest.skip(result.stderr.strip() or result.stdout.strip())
        return
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"symlink creation unavailable: {exc}")


class TestMemoryAndPromptLinkContainment:
    def test_memory_store_and_prompt_init_refuse_linked_directories(self, tmp_path):
        import os
        import shutil

        from nanobot.security.workspace_policy import WorkspaceBoundaryError
        from nanobot.utils.workspace_prompts import initialize_workspace_prompt

        workspace = tmp_path / "workspace"
        outside = tmp_path / "outside"
        workspace.mkdir()
        outside.mkdir()
        store = MemoryStore(workspace, max_history_entries=1)

        # Seed outside files so we can prove none are created or overwritten
        out_history = outside / "history.jsonl"
        out_history.write_text(
            '{"cursor": 1, "timestamp": "2026-01-01 00:00", "content": "a"}\n'
            '{"cursor": 2, "timestamp": "2026-01-01 00:01", "content": "b"}\n',
            encoding="utf-8",
        )
        orig_history = out_history.read_text(encoding="utf-8")
        out_cursor = outside / ".cursor"
        out_cursor.write_text("orig-cursor", encoding="utf-8")
        out_dream = outside / ".dream_cursor"
        out_dream.write_text("orig-dream", encoding="utf-8")
        out_memory = outside / "MEMORY.md"
        out_memory.write_text("orig-memory", encoding="utf-8")

        shutil.rmtree(workspace / "memory")
        mem_link = workspace / "memory"
        _make_dir_link(mem_link, outside)
        prompts_link = workspace / "prompts"
        _make_dir_link(prompts_link, outside)
        try:
            with pytest.raises(WorkspaceBoundaryError):
                store.append_history("summary")
            with pytest.raises(WorkspaceBoundaryError):
                store.set_last_dream_cursor(5)
            with pytest.raises(WorkspaceBoundaryError):
                store.write_memory("overwritten")
            with pytest.raises(WorkspaceBoundaryError):
                store.compact_history()

            assert out_history.read_text(encoding="utf-8") == orig_history
            assert out_cursor.read_text(encoding="utf-8") == "orig-cursor"
            assert out_dream.read_text(encoding="utf-8") == "orig-dream"
            assert out_memory.read_text(encoding="utf-8") == "orig-memory"

            assert initialize_workspace_prompt(workspace / "prompts" / "dream.md", "default") is False
            assert not (outside / "dream.md").exists()
        finally:
            for link in (mem_link, prompts_link):
                if os.name == "nt":
                    link.rmdir()
                else:
                    link.unlink()

    def test_memory_store_and_prompt_init_refuse_file_symlinks(self, tmp_path):
        from nanobot.security.workspace_policy import WorkspaceBoundaryError
        from nanobot.utils.workspace_prompts import initialize_workspace_prompt

        workspace = tmp_path / "workspace"
        outside = tmp_path / "outside"
        workspace.mkdir()
        outside.mkdir()
        store = MemoryStore(workspace)

        target1 = outside / "target1.txt"
        target2 = outside / "target2.txt"
        target3 = outside / "target3.txt"
        target1.write_text("orig1", encoding="utf-8")
        target2.write_text("orig2", encoding="utf-8")
        target3.write_text("orig3", encoding="utf-8")
        try:
            store.history_file.symlink_to(target1)
            store._cursor_file.symlink_to(target2)
            store._dream_cursor_file.symlink_to(target3)
            (workspace / "prompts").mkdir()
            (workspace / "prompts" / "dream.md").symlink_to(outside / "created.txt")
        except OSError as exc:
            pytest.skip(f"file symlink creation unavailable: {exc}")

        with pytest.raises(WorkspaceBoundaryError):
            store.append_history("summary")
        with pytest.raises(WorkspaceBoundaryError):
            store.set_last_dream_cursor(5)
        assert target1.read_text(encoding="utf-8") == "orig1"
        assert target2.read_text(encoding="utf-8") == "orig2"
        assert target3.read_text(encoding="utf-8") == "orig3"

        assert initialize_workspace_prompt(workspace / "prompts" / "dream.md", "default") is False
        assert not (outside / "created.txt").exists()
