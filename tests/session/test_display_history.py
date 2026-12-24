from __future__ import annotations

import base64
import json
import sqlite3
import subprocess
import sys
import threading
import zlib
from contextlib import closing
from datetime import datetime
from pathlib import Path

import pytest
from agent.session_helpers import append_session_history

import nanobot.session.state as state_module
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.history_graph import (
    decode_graph,
    decode_graph_parts,
    encode_graph,
    graph_decoding,
)
from nanobot.session.manager import SessionManager
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.webui.forking import create_webui_chat_fork
from nanobot.webui.history import (
    fact_from_record,
    record_from_fact,
)
from nanobot.webui.session_list_index import list_webui_sessions
from nanobot.webui.transcript import WebUITranscriptRecorder, build_webui_thread_response


def _manager(root: Path) -> SessionManager:
    return SessionManager(root / "workspace", sessions_root=root / "sessions")


async def test_display_history_persistence_context_usage_and_projection(tmp_path: Path):
    compact_dir = tmp_path / "compact"
    compact_sessions = _manager(compact_dir)
    compact_session = await compact_sessions.state.get("websocket:compact")
    await compact_sessions.state.finish_turn(compact_session)

    async def append_fact(kind, content):
        await compact_sessions.state.append_history(
            compact_session.key, [HistoryFact(kind, content)], expected_generation=compact_session.generation,
        )

    def meter():
        return compact_sessions._store.project_history(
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
    assert reopened._store.project_history(session.key, lambda history: history.all_facts()) == facts
    model = reopened.read_session_file(session.key)
    assert [message["content"] for message in model["messages"]] == ["question", "answer"]
    payload = reopened._store.project_history(session.key, lambda history: build_webui_thread_response(session.key, history=history))
    assert payload["completed_turn_ids"] == ["turn-1"]
    terminal = next(event for event in payload["events"] if event["event"] == "turn_end")
    assert terminal["failure_message"] == "model unavailable" and terminal["outcome"] == "failed"
    assert terminal["round_usages"] == [{"total_tokens": 30}]
    assert any(event.get("edits") == facts[2].content["edits"] for event in payload["events"])
    assert next(event for event in payload["events"] if event["event"] == "stream_end")["response_sources"] == facts[3].content["response_sources"]
    await reopened.state.aclose()

    record = {
        "event": "message", "chat_id": "activity", "kind": "progress",
        "text": "Inspecting workspace", "reply_to": "message-1", "created_at_ms": 1000,
        "agent_ui": {"version": 1, "status": "working", "label": "Inspecting workspace"},
    }
    fact = HistoryFact.decode(fact_from_record(record).encode())
    assert record_from_fact(fact, "websocket:activity") == record


async def test_display_history_generation_and_stream_recording(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    unbound_sessions = _manager(tmp_path / "unbound")
    unbound_key = "websocket:current"
    await unbound_sessions.state.get(unbound_key)
    await unbound_sessions.state.reset(unbound_key)
    unbound_fact = HistoryFact(HistoryKind.INPUT, {"text": "new message"})
    await unbound_sessions.state.append_history(unbound_key, [unbound_fact], expected_generation=None)
    assert await unbound_sessions.state.project_history(unbound_key, lambda history: list(history.all_facts())) == [unbound_fact]
    await unbound_sessions.state.aclose()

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

    crash_cases = []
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
        proc = subprocess.Popen(
            [sys.executable, str(child), str(case_dir), str(committed)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        crash_cases.append((committed, case_dir, source, proc))

    for committed, case_dir, source, proc in crash_cases:
        _, stderr = proc.communicate(timeout=15)
        assert proc.returncode == (92 if committed else 91), (committed, stderr.decode("utf-8", errors="replace"))
        reopened = _manager(case_dir)
        fork = reopened.read_session_file("websocket:fork")
        facts = reopened._store.project_history("websocket:fork", lambda history: history.all_facts())
        if committed:
            assert [message["content"] for message in fork["messages"]] == ["question", "answer"]
            assert [fact.kind for fact in facts] == [HistoryKind.INPUT, HistoryKind.ANSWER, HistoryKind.COMPLETION, HistoryKind.FORK_BOUNDARY]
        else:
            assert fork is None and facts == []
        assert reopened.read_session_file(source.key)["messages"] == source.messages
        await reopened.state.aclose()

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


def graph(count=5):
    return {"nodes": [{"path": f"/{n}.md", "name": f"{n}.md", "tokens": 10, "state": "loaded"} for n in range(count)], "edges": []}


def test_graph_codec_roundtrip_parts_and_invalid_payloads():
    system, reads = graph(1), graph(1)
    system["nodes"][0]["tokens"] = 20
    reads["nodes"][0]["tokens"] = 7
    parts = {"kind": "context_graph_parts", "stage": graph(0), "system": system, "reads": reads}
    fact = fact_from_record({"event": "model_request", "context_graph": parts, "turn_id": "turn"})
    stored = HistoryFact.decode(fact.encode())
    assert decode_graph_parts(stored.content["context_graph"]) == parts
    projected = record_from_fact(stored, "websocket:test")
    assert projected["context_graph"] == {
        "nodes": [{"path": "/0.md", "name": "0.md", "tokens": 27, "state": "loaded"}], "edges": [],
    }
    copied = HistoryFact.decode(stored.encode())
    assert record_from_fact(copied, "websocket:fork")["context_graph"] == projected["context_graph"]

    original = graph()
    fact2 = fact_from_record({"event": "model_request", "context_graph": original})
    stored2 = json.loads(fact2.encode())
    assert isinstance(stored2["content"]["context_graph"], str)
    restored = record_from_fact(HistoryFact.decode(json.dumps(stored2)), "websocket:test")
    assert restored["context_graph"] == original
    copied2 = HistoryFact.decode(HistoryFact.decode(fact2.encode()).encode())
    assert record_from_fact(copied2, "websocket:fork")["context_graph"] == original
    assert fact2.content["context_graph"] == original

    for value in (
        "graph-columns-v1:12:12:not-base64",
        "graph-columns-v1:2:2:" + base64.b64encode(zlib.compress(b"[]" * 1000)).decode(),
        "zlib-json-v99:anything",
    ):
        event = record_from_fact(HistoryFact(HistoryKind.MODEL_REQUEST, {"request_id": "request", "context_graph": value}), "websocket:test")
        assert event["request_id"] == "request", value
        assert "context_graph" not in event, value

    for indices in ([0, 99], [True, 0], [0]):
        raw = json.dumps([[["/0.md", "0.md", 10, "loaded"]], indices]).encode()
        encoded = f"graph-columns-v1:1000:{len(raw)}:" + base64.b64encode(zlib.compress(raw)).decode()
        assert decode_graph(encoded) is None, indices


def test_graph_decoding_dedup_and_entity_sharing(monkeypatch):
    import nanobot.session.history_graph as codec

    for compressed in (False, True):
        with monkeypatch.context() as mp:
            value = encode_graph(graph()) if compressed else graph()
            method = "columns" if compressed else "inline"
            original = getattr(codec.GraphDecoder, method)
            calls = 0

            def parse(self, *args, _orig=original):
                nonlocal calls
                calls += 1
                return _orig(self, *args)

            mp.setattr(codec.GraphDecoder, method, parse)
            with graph_decoding():
                first = decode_graph(value)
                second = decode_graph(json.loads(json.dumps(value)))
                assert first is second
                assert calls == 1
            first["nodes"].clear()
            with graph_decoding():
                assert len(decode_graph(value)["nodes"]) == 5
                assert calls == 2

    for compressed in (False, True):
        initial = graph(2)
        later = graph(3)
        initial["edges"] = [{"source": "/0.md", "target": "/1.md"}]
        later["edges"] = [{"source": "/0.md", "target": "/1.md"}, {"source": "/1.md", "target": "/2.md"}]
        later["nodes"][0]["tokens"] = 20
        with graph_decoding():
            first = decode_graph(encode_graph(initial) if compressed else initial)
            second = decode_graph(encode_graph(later) if compressed else later)
        assert first == initial and second == later
        assert first["nodes"][1] is second["nodes"][1]
        assert first["edges"][0] is second["edges"][0]
        assert first["nodes"][0] is not second["nodes"][0]


def test_graph_byte_limits_and_oversized_rejection(tmp_path, monkeypatch):
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.session.display_history.MAX_HISTORY_FACT_BYTES", 2000)
        with pytest.raises(ValueError, match="8 MiB"):
            HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": graph(100)}).encode()
        parts = {"kind": "context_graph_parts", "stage": graph(30), "system": graph(30), "reads": graph(30)}
        with pytest.raises(ValueError, match="8 MiB"):
            HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": parts}).encode()

    with monkeypatch.context() as mp:
        fact = HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": graph(1), "text": "answer" * 20})
        encoded = fact.encode()
        raw = json.loads(encoded)
        assert raw["uncompressed_bytes"] < len(encoded.encode("utf-8")) - 1
        mp.setattr("nanobot.session.display_history.MAX_HISTORY_FACT_BYTES", len(encoded.encode("utf-8")) - 1)
        with pytest.raises(ValueError, match="8 MiB"):
            fact.encode()

    sessions = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions")
    key = "websocket:oversized"
    sessions.get_or_create(key)
    oversized = graph(1)
    oversized["nodes"][0]["name"] = "a" * (8 * 1024 * 1024)
    with pytest.raises(ValueError, match="8 MiB"):
        append_session_history(sessions, key, [HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": oversized})])
    assert sessions._store.project_history(key, lambda history: list(history.all_facts())) == []


async def test_off_loop_graph_compression_and_recorder_batch(tmp_path, monkeypatch):
    import nanobot.session.history_graph as codec
    from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY

    sessions = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions")
    try:
        with monkeypatch.context() as mp:
            session = await sessions.state.get("websocket:graph")
            loop_thread = threading.get_ident()
            compress = codec._compress
            calls = []

            def checked_compress(value):
                calls.append(threading.get_ident())
                assert calls[-1] != loop_thread
                return compress(value)

            codec._compress_small.cache_clear()
            mp.setattr(codec, "_compress", checked_compress)
            for index in range(3):
                await sessions.state.append_history(session.key, [
                    fact_from_record({"event": "user", "text": "Question", "turn_id": str(index)}),
                    fact_from_record({"event": "model_request", "turn_id": str(index), "request_id": str(index), "run_id": str(index), "sequence": 2, "phase": "completed", "request_usage": {"context_tokens": 10 + index}, "context_graph": graph()}),
                    fact_from_record({"event": "turn_end", "turn_id": str(index)}),
                ], expected_generation=session.generation)
            assert len(calls) == 1
            payload = await sessions.state.project_history(session.key, lambda history: build_webui_thread_response(session.key, history=history, include_model_requests=True))
            requests = [event for event in payload["events"] if event["event"] == "model_request"]
            assert [event["request_id"] for event in requests] == ["0", "1", "2"]
            assert [event["request_usage"]["context_tokens"] for event in requests] == [10, 11, 12]
            assert requests[0]["context_graph"] is requests[1]["context_graph"]
            assert requests[0]["context_graph"] == graph()

        with monkeypatch.context() as mp:
            session2 = await sessions.state.get("websocket:batch")
            loop_thread2 = threading.get_ident()
            encode = HistoryFact.encode
            encode_calls = []

            def checked_encode(fact):
                encode_calls.append(fact.kind)
                assert threading.get_ident() != loop_thread2
                return encode(fact)

            mp.setattr(HistoryFact, "encode", checked_encode)
            recorder = WebUITranscriptRecorder(sessions)
            valid = await recorder.append_many("batch", [
                {"event": "user", "text": "question"},
                {"event": "model_request", "request_id": "request", "run_id": "run", "sequence": 1, "phase": "started", "context_graph": graph()},
                {"event": "message", "text": object()},
            ], metadata={HISTORY_GENERATION_METADATA_KEY: session2.generation})
            assert valid is False
            assert encode_calls == [HistoryKind.INPUT, HistoryKind.MODEL_REQUEST, HistoryKind.ANSWER]
            records = await sessions.state.project_history(session2.key, lambda history: [record_from_fact(fact, session2.key) for fact in history.all_facts()])
            assert [record["event"] for record in records] == ["user", "model_request"]
            assert records[1]["context_graph"] == graph()
    finally:
        await sessions.state.aclose()
