import base64
import json
import threading
import zlib

import pytest
from agent.session_helpers import append_session_history

from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.history_graph import (
    decode_graph,
    decode_graph_parts,
    encode_graph,
    graph_decoding,
)
from nanobot.session.manager import SessionManager
from nanobot.webui.history import fact_from_record, record_from_fact
from nanobot.webui.transcript import build_webui_thread_response


def graph(count=5):
    return {"nodes": [{"path": f"/{n}.md", "name": f"{n}.md", "tokens": 10, "state": "loaded"} for n in range(count)], "edges": []}


def test_graph_codec_roundtrip_parts_and_invalid_payloads():
    # Provenance parts preserved in storage but merged cleanly in history projection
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

    # Codec roundtrip is self-contained and preserves node order across forks
    original = graph()
    fact2 = fact_from_record({"event": "model_request", "context_graph": original})
    stored2 = json.loads(fact2.encode())
    assert isinstance(stored2["content"]["context_graph"], str)
    restored = record_from_fact(HistoryFact.decode(json.dumps(stored2)), "websocket:test")
    assert restored["context_graph"] == original
    copied2 = HistoryFact.decode(HistoryFact.decode(fact2.encode()).encode())
    assert record_from_fact(copied2, "websocket:fork")["context_graph"] == original
    assert fact2.content["context_graph"] == original

    # Invalid encoded graphs are omitted rather than replaced with an empty graph
    for value in (
        "graph-columns-v1:12:12:not-base64",
        "graph-columns-v1:2:2:" + base64.b64encode(zlib.compress(b"[]" * 1000)).decode(),
        "zlib-json-v99:anything",
    ):
        event = record_from_fact(HistoryFact(HistoryKind.MODEL_REQUEST, {"request_id": "request", "context_graph": value}), "websocket:test")
        assert event["request_id"] == "request", value
        assert "context_graph" not in event, value

    # Compact graph rejects malformed or out-of-range edge indices
    for indices in ([0, 99], [True, 0], [0]):
        raw = json.dumps([[["/0.md", "0.md", 10, "loaded"]], indices]).encode()
        encoded = f"graph-columns-v1:1000:{len(raw)}:" + base64.b64encode(zlib.compress(raw)).decode()
        assert decode_graph(encoded) is None, indices


def test_graph_decoding_dedup_and_entity_sharing(monkeypatch):
    import nanobot.session.history_graph as codec

    # Each decoding page validates identical graphs once and isolates across pages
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

    # Growing snapshots share unchanged node/edge dicts while keeping distinct modified nodes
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
    # Byte limit applies before graph compression for both plain graphs and parts
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.session.display_history.MAX_HISTORY_FACT_BYTES", 2000)
        with pytest.raises(ValueError, match="8 MiB"):
            HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": graph(100)}).encode()
        parts = {"kind": "context_graph_parts", "stage": graph(30), "system": graph(30), "reads": graph(30)}
        with pytest.raises(ValueError, match="8 MiB"):
            HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": parts}).encode()

    # Final envelope obeys size cap even when compression metadata expands small graphs
    with monkeypatch.context() as mp:
        fact = HistoryFact(HistoryKind.MODEL_REQUEST, {"context_graph": graph(1), "text": "answer" * 20})
        encoded = fact.encode()
        raw = json.loads(encoded)
        assert raw["uncompressed_bytes"] < len(encoded.encode("utf-8")) - 1
        mp.setattr("nanobot.session.display_history.MAX_HISTORY_FACT_BYTES", len(encoded.encode("utf-8")) - 1)
        with pytest.raises(ValueError, match="8 MiB"):
            fact.encode()

    # Oversized compressible graph is rejected before persistence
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
    from nanobot.webui.transcript import WebUITranscriptRecorder

    # Storage compresses off event loop and replay retains each request with shared graph
    c1 = tmp_path / "case_compress"
    c1.mkdir()
    with monkeypatch.context() as mp:
        sessions = SessionManager(c1 / "workspace", sessions_root=c1 / "sessions")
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
        await sessions.state.aclose()

    # Recorder batch encodes once off loop and keeps valid members when one item fails
    c2 = tmp_path / "case_batch"
    c2.mkdir()
    with monkeypatch.context() as mp:
        sessions2 = SessionManager(c2 / "workspace", sessions_root=c2 / "sessions")
        session2 = await sessions2.state.get("websocket:batch")
        loop_thread2 = threading.get_ident()
        encode = HistoryFact.encode
        encode_calls = []

        def checked_encode(fact):
            encode_calls.append(fact.kind)
            assert threading.get_ident() != loop_thread2
            return encode(fact)

        mp.setattr(HistoryFact, "encode", checked_encode)
        recorder = WebUITranscriptRecorder(sessions2)
        valid = await recorder.append_many("batch", [
            {"event": "user", "text": "question"},
            {"event": "model_request", "request_id": "request", "run_id": "run", "sequence": 1, "phase": "started", "context_graph": graph()},
            {"event": "message", "text": object()},
        ], metadata={HISTORY_GENERATION_METADATA_KEY: session2.generation})
        assert valid is False
        assert encode_calls == [HistoryKind.INPUT, HistoryKind.MODEL_REQUEST, HistoryKind.ANSWER]
        records = await sessions2.state.project_history(session2.key, lambda history: [record_from_fact(fact, session2.key) for fact in history.all_facts()])
        assert [record["event"] for record in records] == ["user", "model_request"]
        assert records[1]["context_graph"] == graph()
        await sessions2.state.aclose()
