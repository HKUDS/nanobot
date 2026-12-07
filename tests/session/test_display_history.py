from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import threading
from contextlib import closing
from datetime import datetime
from pathlib import Path

import pytest

import nanobot.session.state as state_module
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.location import SessionLocation
from nanobot.session.manager import SessionManager
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.webui.forking import create_webui_chat_fork
from nanobot.webui.history import (
    HISTORY_IMPORT_MARKER,
    collect_legacy_history,
    fact_from_record,
    record_from_fact,
)
from nanobot.webui.session_list_index import list_webui_sessions
from nanobot.webui.transcript import WebUITranscriptRecorder, build_webui_thread_response


def _manager(root: Path) -> SessionManager:
    return SessionManager(root / "workspace", sessions_root=root / "sessions")


def _legacy(directory: Path, key: str, records: list[dict]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{SessionManager.safe_key(key)}.jsonl"
    path.write_text("".join(json.dumps(record, ensure_ascii=False) + "\n" for record in records), encoding="utf-8")
    return path


async def test_display_history_persistence_context_usage_and_projection(tmp_path: Path):
    # Latest context usage resets at successful compaction and tracks snapshot vs completed usage.
    compact_dir = tmp_path / "compact"
    compact_sessions = _manager(compact_dir)
    compact_session = await compact_sessions.state.get("websocket:compact")
    await compact_sessions.state.finish_turn(compact_session)

    async def append_fact(kind, content):
        await compact_sessions.state.append_history(
            compact_session.key, [HistoryFact(kind, content)], expected_generation=compact_session.generation,
        )

    def meter():
        return compact_sessions.project_history(
            compact_session.key, lambda reader: reader.latest_context_usage(compact_session.generation),
        )

    await append_fact(HistoryKind.MODEL_REQUEST, {"phase": "completed", "request_usage": {"prompt_tokens": 800}, "context_window_tokens": 1000})
    await append_fact(HistoryKind.COMPACTION, {"phase": "succeeded"})
    assert meter() is None
    await append_fact(HistoryKind.COMPACTION, {"phase": "succeeded", "context_snapshot": {
        "estimated_tokens": 200, "context_window_tokens": 1000, "graph": {"nodes": [], "edges": []},
    }})
    await append_fact(HistoryKind.MODEL_REQUEST, {"phase": "started", "context_window_tokens": 1000})
    assert meter() == (200, 1000, True)
    await append_fact(HistoryKind.MODEL_REQUEST, {"phase": "completed", "request_usage": {"prompt_tokens": 220}, "context_window_tokens": 1000})
    assert meter() == (220, 1000, False)
    await compact_sessions.state.aclose()

    # Display facts survive reopen without entering model history and project into thread response.
    durable_dir = tmp_path / "durable"
    sessions = _manager(durable_dir)
    session = await sessions.state.get("websocket:durable")
    session.add_message("user", "question")
    session.add_message("assistant", "answer")
    await sessions.state.finish_turn(session)
    facts = [
        HistoryFact(HistoryKind.INPUT, {"text": "question"}, "turn-1", "user", 1, 1000),
        HistoryFact(HistoryKind.REASONING_SEGMENT, {"text": "reasoning"}, "turn-1", "reasoning", 2, 1001),
        HistoryFact(HistoryKind.FILE_ACTIVITY, {"edits": [{"path": "a.py", "diff": "-old\n+new"}]}, "turn-1", "activity", 3, 1002),
        HistoryFact(HistoryKind.ANSWER_SEGMENT, {"text": "answer", "response_sources": [{
            "provider": "test", "model": "actual-fallback", "preset": "default", "fallback": True,
        }]}, "turn-1", "answer", 4, 1003),
        HistoryFact(HistoryKind.COMPLETION, {"usage": {"total_tokens": 30}, "round_usages": [{"total_tokens": 30}],
                    "latency_ms": 40, "outcome": "failed", "failure_message": "model unavailable"},
                    "turn-1", "complete", 5, 1004),
    ]
    await sessions.state.append_history(session.key, facts, expected_generation=session.generation)
    with closing(sqlite3.connect(sessions.sessions_dir / "sessions.sqlite3")) as db:
        stored = db.execute("SELECT record FROM history_entries ORDER BY position").fetchall()
        assert [json.loads(row[0])["kind"] for row in stored] == [fact.kind for fact in facts]
        assert all("chat_id" not in json.loads(row[0]) and "event" not in json.loads(row[0]) for row in stored)
    await sessions.state.aclose()

    reopened = _manager(durable_dir)
    assert reopened.project_history(session.key, lambda history: history.all_facts()) == facts
    model = reopened.read_session_file(session.key)
    assert [message["content"] for message in model["messages"]] == ["question", "answer"]
    payload = reopened.project_history(session.key, lambda history: build_webui_thread_response(session.key, history=history))
    assert payload["completed_turn_ids"] == ["turn-1"]
    terminal = next(event for event in payload["events"] if event["event"] == "turn_end")
    assert terminal["failure_message"] == "model unavailable" and terminal["outcome"] == "failed"
    assert terminal["round_usages"] == [{"total_tokens": 30}]
    assert any(event.get("edits") == facts[2].content["edits"] for event in payload["events"])
    assert next(event for event in payload["events"] if event["event"] == "stream_end")["response_sources"] == facts[3].content["response_sources"]
    await reopened.state.aclose()

    # Message projection adapter round-trips reply_to and agent_ui activity metadata.
    record = {
        "event": "message", "chat_id": "activity", "kind": "progress",
        "text": "Inspecting workspace", "reply_to": "message-1", "created_at_ms": 1000,
        "agent_ui": {"version": 1, "status": "working", "label": "Inspecting workspace"},
    }
    fact = HistoryFact.decode(fact_from_record(record).encode())
    assert record_from_fact(fact, "websocket:activity") == record


async def test_display_history_generation_and_stream_recording(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Unbound display append targets the current session after reset.
    unbound_sessions = _manager(tmp_path / "unbound")
    unbound_key = "websocket:current"
    await unbound_sessions.state.get(unbound_key)
    await unbound_sessions.state.reset(unbound_key)
    unbound_fact = HistoryFact(HistoryKind.INPUT, {"text": "new message"})
    await unbound_sessions.state.append_history(unbound_key, [unbound_fact], expected_generation=None)
    assert await unbound_sessions.state.project_history(unbound_key, lambda history: list(history.all_facts())) == [unbound_fact]
    await unbound_sessions.state.aclose()

    # Delete and recreate reject writes carrying the previous generation.
    gen_sessions = _manager(tmp_path / "generation")
    gen_key = "websocket:generation"
    first = await gen_sessions.state.get(gen_key)
    first.add_message("user", "old")
    await gen_sessions.state.finish_turn(first)
    old_fact = HistoryFact(HistoryKind.INPUT, {"text": "old"})
    await gen_sessions.state.append_history(gen_key, [old_fact], expected_generation=first.generation)
    assert await gen_sessions.state.delete(gen_key)
    with pytest.raises(SessionConflictError):
        await gen_sessions.state.append_history(gen_key, [old_fact], expected_generation=first.generation)
    assert await gen_sessions.state.project_history(gen_key, lambda history: history.revision) is None
    second = await gen_sessions.state.get(gen_key)
    second.add_message("user", "new")
    await gen_sessions.state.finish_turn(second)
    with pytest.raises(SessionConflictError):
        await gen_sessions.state.append_history(gen_key, [old_fact], expected_generation=first.generation)
    assert await gen_sessions.state.project_history(gen_key, lambda history: history.all_facts()) == []
    await gen_sessions.state.aclose()

    # Stream recorder stores only completed segments, not intermediate deltas.
    stream_sessions = _manager(tmp_path / "stream")
    stream_key = "websocket:stream"
    generation, _ = await stream_sessions.state.open_with_metadata(stream_key, {})
    recorder = WebUITranscriptRecorder(stream_sessions)
    metadata = {"_history_generation": generation, "_webui_turn_id": "turn"}
    for _ in range(8):
        assert await recorder.prepare_and_append_stream_event(
            "stream", {"event": "delta", "text": "x"}, completed_text=None, metadata=metadata, phase="answer",
        )
    assert await recorder.prepare_and_append_stream_event(
        "stream", {"event": "stream_end"}, completed_text="x" * 8, metadata=metadata, phase="answer",
    )
    stream_facts = await stream_sessions.state.project_history(stream_key, lambda history: history.all_facts())
    assert [fact.kind for fact in stream_facts] == [HistoryKind.ANSWER_SEGMENT]
    assert stream_facts[0].content["text"] == "x" * 8
    await stream_sessions.state.aclose()

    # Large display fact encoding and copying happen off the runtime loop thread.
    large_sessions = _manager(tmp_path / "large")
    large_session = await large_sessions.state.get_header("websocket:large-activity")
    runtime_thread = threading.get_ident()
    encode, copy = HistoryFact.encode, state_module.deepcopy

    def worker_encode(fact):
        assert threading.get_ident() != runtime_thread
        return encode(fact)

    def worker_copy(value, *args, **kwargs):
        if isinstance(value, list) and value and isinstance(value[0], HistoryFact):
            assert threading.get_ident() != runtime_thread
        return copy(value, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(HistoryFact, "encode", worker_encode)
        mp.setattr(state_module, "deepcopy", worker_copy)
        large_recorder = WebUITranscriptRecorder(large_sessions)
        assert await large_recorder.prepare_and_append("large-activity", {
            "event": "message", "kind": "tool_hint", "text": "exec",
            "tool_events": [{"tool": "exec", "result": "x" * 1_000_000}],
        }, metadata={"_history_generation": large_session.generation})
    large_facts = await large_sessions.state.project_history(large_session.key, lambda history: history.all_facts())
    assert len(large_facts[0].content["tool_events"][0]["result"]) == 1_000_000
    await large_sessions.state.aclose()


async def test_fork_atomicity_rollback_crash_safety_and_timestamps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Fork rolls back both model and display histories if display copy fails.
    rollback_sessions = _manager(tmp_path / "rollback")
    rollback_source = await rollback_sessions.state.get("websocket:source")
    rollback_source.add_message("user", "question")
    rollback_source.add_message("assistant", "answer")
    await rollback_sessions.state.finish_turn(rollback_source)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.forking.uuid.uuid4", lambda: "failed-fork")
        original = rollback_sessions._store.append_history

        def fail(key, facts, *, expected_generation):
            original(key, facts, expected_generation=expected_generation)
            raise OSError("disk full")

        mp.setattr(rollback_sessions._store, "append_history", fail)
        with pytest.raises(OSError, match="disk full"):
            await create_webui_chat_fork(rollback_sessions, source_chat_id="source", before_user_index=1)
    assert await rollback_sessions.state.read_metadata("websocket:failed-fork") is None
    assert await rollback_sessions.state.project_history("websocket:failed-fork", lambda history: history.all_facts()) == []
    assert (await rollback_sessions.state.get(rollback_source.key)).messages == rollback_source.messages
    await rollback_sessions.state.aclose()

    # Real process exit before or after commit never splits fork model and display histories.
    for committed in (False, True):
        case_dir = tmp_path / f"crash_committed_{committed}"
        case_dir.mkdir()
        sessions = _manager(case_dir)
        source = await sessions.state.get("websocket:source")
        source.add_message("user", "question")
        source.add_message("assistant", "answer")
        await sessions.state.finish_turn(source)
        await sessions.state.append_history(source.key, [
            HistoryFact(HistoryKind.INPUT, {"text": "question"}),
            HistoryFact(HistoryKind.ANSWER, {"text": "answer"}),
            HistoryFact(HistoryKind.COMPLETION),
        ], expected_generation=source.generation)
        await sessions.state.aclose()
        child = case_dir / "crash.py"
        child.write_text('''import asyncio, os, sys
from pathlib import Path
from nanobot.session.manager import SessionManager
root = Path(sys.argv[1])
sessions = SessionManager(root / "workspace", sessions_root=root / "sessions")
original = sessions._store.append_history
def append(key, facts, *, expected_generation):
    original(key, facts, expected_generation=expected_generation)
    if sys.argv[2] == "False":
        os._exit(91)
sessions._store.append_history = append
async def run():
    await sessions.state.fork("websocket:source", "websocket:fork", 1)
    os._exit(92)
asyncio.run(run())
''', encoding="utf-8")
        result = subprocess.run([sys.executable, str(child), str(case_dir), str(committed)], capture_output=True, timeout=15)
        assert result.returncode == (92 if committed else 91), (committed, result.stderr.decode("utf-8", errors="replace"))
        reopened = _manager(case_dir)
        fork = reopened.read_session_file("websocket:fork")
        facts = reopened.project_history("websocket:fork", lambda history: history.all_facts())
        if committed:
            assert [message["content"] for message in fork["messages"]] == ["question", "answer"]
            assert [fact.kind for fact in facts] == [HistoryKind.INPUT, HistoryKind.ANSWER, HistoryKind.COMPLETION, HistoryKind.FORK_BOUNDARY]
        else:
            assert fork is None and facts == []
        assert reopened.read_session_file(source.key)["messages"] == source.messages
        await reopened.state.aclose()

    # New fork activity uses creation time rather than inherited source history timestamps.
    for stored_display in (False, True):
        case_dir = tmp_path / f"fork_time_{stored_display}"
        sessions = _manager(case_dir)
        source = await sessions.state.get("websocket:old-source")
        old_time = datetime(2020, 1, 1)
        source.add_message("user", "old question", timestamp=old_time.isoformat())
        source.add_message("assistant", "old answer", timestamp=old_time.isoformat())
        await sessions.state.finish_turn(source)
        if stored_display:
            old_ms = int(old_time.timestamp() * 1000)
            await sessions.state.append_history(source.key, [
                HistoryFact(HistoryKind.INPUT, {"text": "old question"}, created_at_ms=old_ms),
                HistoryFact(HistoryKind.ANSWER, {"text": "old answer"}, created_at_ms=old_ms),
                HistoryFact(HistoryKind.COMPLETION, created_at_ms=old_ms),
            ], expected_generation=source.generation)
        forked = await create_webui_chat_fork(sessions, source_chat_id="old-source", before_user_index=1)
        assert forked is not None, stored_display
        _, fork_key = forked
        fork = await sessions.state.get(fork_key)
        facts = await sessions.state.project_history(fork_key, lambda history: history.all_facts())
        assert facts[-1].kind is HistoryKind.FORK_BOUNDARY, stored_display
        assert facts[-1].created_at_ms == int(fork.created_at.timestamp() * 1000), stored_display
        rows = list_webui_sessions(sessions, await sessions.state.list_metadata())
        assert rows[0]["key"] == fork_key, stored_display
        await sessions.state.aclose()


async def test_legacy_import_atomicity_segments_corrupt_and_identity(tmp_path: Path):
    # Legacy import is atomic, repeatable, leaves backup untouched, and deletion cannot resurrect it.
    atomic_dir = tmp_path / "atomic"
    sessions = _manager(atomic_dir)
    directory = atomic_dir / "legacy"
    path = _legacy(directory, "websocket:imported", [
        {"event": "user", "chat_id": "imported", "text": "hello", "created_at_ms": 1000},
        {"event": "delta", "chat_id": "imported", "text": "an"},
        {"event": "delta", "chat_id": "imported", "text": "swer"},
        {"event": "stream_end", "chat_id": "imported"},
        {"event": "turn_end", "chat_id": "imported"},
    ])
    before = path.read_bytes()

    def collect(rows):
        return collect_legacy_history(rows, directory=directory)

    await sessions.state.migrate_history(HISTORY_IMPORT_MARKER, collect)
    facts = await sessions.state.project_history("websocket:imported", lambda history: history.all_facts())
    assert [fact.kind for fact in facts] == [HistoryKind.INPUT, HistoryKind.ANSWER_SEGMENT, HistoryKind.COMPLETION]
    assert facts[1].content["text"] == "answer"
    assert path.read_bytes() == before
    await sessions.state.migrate_history(HISTORY_IMPORT_MARKER, collect)
    assert await sessions.state.project_history("websocket:imported", lambda history: history.all_facts()) == facts
    assert await sessions.state.delete("websocket:imported")
    await sessions.state.aclose()
    reopened = _manager(atomic_dir)
    await reopened.state.migrate_history(HISTORY_IMPORT_MARKER, collect)
    assert await reopened.state.read_metadata("websocket:imported") is None
    await reopened.state.aclose()

    # Corrupt legacy input rolls back import marker and all records until repaired.
    corrupt_dir = tmp_path / "corrupt"
    corrupt_sessions = _manager(corrupt_dir)
    corrupt_legacy = corrupt_dir / "legacy"
    _legacy(corrupt_legacy, "websocket:first", [{"event": "user", "chat_id": "first", "text": "safe"}])
    corrupt = _legacy(corrupt_legacy, "websocket:second", [{"event": "user", "chat_id": "second", "text": "also safe"}])
    with corrupt.open("a", encoding="utf-8") as handle:
        handle.write('{"event":\n')
    with pytest.raises(ValueError, match="cannot import history"):
        await corrupt_sessions.state.migrate_history(
            HISTORY_IMPORT_MARKER, lambda rows: collect_legacy_history(rows, directory=corrupt_legacy),
        )
    assert await corrupt_sessions.state.list_sessions() == []
    with closing(sqlite3.connect(corrupt_sessions.sessions_dir / "sessions.sqlite3")) as db:
        assert db.execute("SELECT value FROM storage_meta WHERE key=?", (HISTORY_IMPORT_MARKER,)).fetchone() is None
    _legacy(corrupt_legacy, "websocket:second", [{"event": "user", "chat_id": "second", "text": "fixed"}])
    await corrupt_sessions.state.migrate_history(
        HISTORY_IMPORT_MARKER, lambda rows: collect_legacy_history(rows, directory=corrupt_legacy),
    )
    assert {row["key"] for row in await corrupt_sessions.state.list_sessions()} == {"websocket:first", "websocket:second"}
    await corrupt_sessions.state.aclose()

    # Segments import in numeric order without trusting a damaged manifest.
    seg_dir = tmp_path / "segments"
    seg_sessions = _manager(seg_dir)
    seg_legacy = seg_dir / "legacy"
    segments = seg_legacy / "websocket_order.segments"
    segments.mkdir(parents=True)
    for number in (2, 1):
        (segments / f"{number:06}.jsonl").write_text(
            json.dumps({"event": "message", "chat_id": "order", "text": str(number)}) + "\n", encoding="utf-8",
        )
    (segments / "manifest.json").write_text("broken cached manifest", encoding="utf-8")
    _legacy(seg_legacy, "websocket:order", [{"event": "message", "chat_id": "order", "text": "3"}])
    await seg_sessions.state.migrate_history(
        HISTORY_IMPORT_MARKER, lambda rows: collect_legacy_history(rows, directory=seg_legacy),
    )
    assert await seg_sessions.state.project_history(
        "websocket:order", lambda history: [fact.content["text"] for fact in history.all_facts()],
    ) == ["1", "2", "3"]
    await seg_sessions.state.aclose()

    # Orphan lossy filename without recorded identity raises ambiguity error.
    orphan_legacy = tmp_path / "orphan" / "legacy"
    _legacy(orphan_legacy, "websocket:a_b", [{"event": "message", "text": "unknown whether a_b or a:b"}])
    with pytest.raises(ValueError, match="ambiguous legacy history identity"):
        collect_legacy_history([], directory=orphan_legacy)

    # Legacy activity without record timestamps preserves the file mtime.
    mtime_dir = tmp_path / "mtime"
    mtime_sessions = _manager(mtime_dir)
    mtime_session = await mtime_sessions.state.get_header("websocket:old-activity")
    mtime_legacy = mtime_dir / "legacy"
    mtime_path = _legacy(mtime_legacy, mtime_session.key, [{
        "event": "message", "chat_id": "old-activity", "text": "historical display activity",
    }])
    os.utime(mtime_path, (1760000000, 1760000000))
    await mtime_sessions.state.migrate_history(
        HISTORY_IMPORT_MARKER, lambda rows: collect_legacy_history(rows, directory=mtime_legacy),
    )
    rows = list_webui_sessions(mtime_sessions, await mtime_sessions.state.list_metadata())
    assert datetime.fromisoformat(rows[0]["updated_at"]).timestamp() == 1760000000
    assert rows[0]["preview"] == "historical display activity"
    await mtime_sessions.state.aclose()


async def test_legacy_import_multi_workspace_ownership(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Legacy import waits for each unmigrated workspace owner without stealing or mutating sources.
    wait_dir = tmp_path / "wait_owner"
    root = wait_dir / "sessions"
    directory = wait_dir / "webui"
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.history.get_webui_dir", lambda: directory)
        locations = {}
        sources = {}
        for name in ("first", "second"):
            location = SessionLocation(wait_dir / name, sessions_root=root)
            locations[name] = location
            key = f"websocket:{name}"
            source = location.sessions_dir / f"{SessionLocation.storage_key(key)}.jsonl"
            source.write_text("\n".join(json.dumps(record) for record in [
                {"_type": "metadata", "key": key, "metadata": {}},
                {"role": "user", "content": f"question {name}"},
            ]) + "\n", encoding="utf-8")
            display = _legacy(directory, key, [
                {"event": "user", "chat_id": name, "text": f"question {name}"},
                {"event": "message", "chat_id": name, "text": f"answer {name}"},
                {"event": "turn_end", "chat_id": name},
            ])
            sources.update({path: path.read_bytes() for path in (source, display)})

        async def initialize(name: str):
            sessions = SessionManager(wait_dir / name, sessions_root=root)
            key = f"websocket:{name}"
            try:
                await WebUITranscriptRecorder(sessions).initialize()
                assert [row["key"] for row in await sessions.state.list_sessions()] == [key]
                session = await sessions.state.read(key)
                assert session is not None
                assert session.messages == [{"role": "user", "content": f"question {name}"}]
                facts = await sessions.state.project_history(key, lambda history: history.all_facts())
                assert [(fact.kind, fact.content.get("text")) for fact in facts] == [
                    (HistoryKind.INPUT, f"question {name}"),
                    (HistoryKind.ANSWER, f"answer {name}"),
                    (HistoryKind.COMPLETION, None),
                ]
            finally:
                await sessions.state.aclose()

        await initialize("second")
        assert not (locations["first"].sessions_dir / "sessions.sqlite3").exists()
        await initialize("first")
        await initialize("second")
        await initialize("first")
        assert {path: path.read_bytes() for path in sources} == sources

    # Claimed legacy ownership survives deletion and prevents re-import into a new workspace.
    owned_dir = tmp_path / "owned"
    owned_root = owned_dir / "sessions"
    legacy = owned_dir / "webui"
    legacy.mkdir(parents=True)
    key = "websocket:owned"
    (legacy / f"{SessionManager.safe_key(key)}.jsonl").write_text(
        '{"event":"user","chat_id":"owned","text":"keep ownership"}\n', encoding="utf-8",
    )
    first = SessionManager(owned_dir / "first", sessions_root=owned_root)
    await first.state.migrate_history(HISTORY_IMPORT_MARKER, lambda rows: collect_legacy_history(
        rows, directory=legacy, namespace=first.sessions_dir,
    ))
    await first.state.delete(key)
    await first.state.aclose()
    second = SessionManager(owned_dir / "second", sessions_root=owned_root)
    await second.state.migrate_history(HISTORY_IMPORT_MARKER, lambda rows: collect_legacy_history(
        rows, directory=legacy, namespace=second.sessions_dir,
    ))
    assert await second.state.read(key) is None
    await second.state.aclose()
