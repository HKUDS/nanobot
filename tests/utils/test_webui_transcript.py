from __future__ import annotations

import json

import pytest

import nanobot.webui.transcript as transcript_module
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.webui.history import fact_from_record
from nanobot.webui.transcript import WEBUI_TRANSCRIPT_SCHEMA_VERSION, TranscriptReplayStats


def _append_numbered_turn(history, key: str, chat_id: str, idx: int) -> None:
    history.append(
        key,
        {"event": "user", "chat_id": chat_id, "text": f"question {idx} " + ("x" * 24)},
    )
    history.append(
        key,
        {"event": "message", "chat_id": chat_id, "text": f"answer {idx} " + ("y" * 24)},
    )
    history.append(key, {"event": "turn_end", "chat_id": chat_id})


def _write_history_turns(history, tmp_path, monkeypatch, key: str, chat_id: str, count: int) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    for idx in range(1, count + 1):
        _append_numbered_turn(history, key, chat_id, idx)


def _conversation_events(payload: dict) -> list[dict]:
    messages: list[dict] = []
    for event in payload["events"]:
        name = event.get("event")
        if name == "user_message":
            role = "user"
        elif name == "message" and event.get("kind") is None:
            role = "assistant"
        elif name == "stream_end" and isinstance(event.get("text"), str):
            role = "assistant"
        else:
            continue
        messages.append({
            "id": event["projection_id"],
            "role": role,
            "content": event.get("text", ""),
        })
    return messages


def _message_contents(payload: dict) -> list[str]:
    return [str(message.get("content") or "") for message in _conversation_events(payload)]


def _numbered_turn_texts(start: int, end: int) -> list[str]:
    return [
        text
        for idx in range(start, end + 1)
        for text in (f"question {idx} " + ("x" * 24), f"answer {idx} " + ("y" * 24))
    ]


def test_append_read_timestamps_schema_and_revision(history, tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Roundtrip
    key_rt = "websocket:t1"
    history.append(key_rt, {"event": "user", "chat_id": "t1", "text": "hello"})
    lines = history.read(key_rt)
    assert len(lines) == 1
    assert lines[0]["text"] == "hello"

    # Created-at timestamp
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.transcript.time.time", lambda: 1_700_000_000.0)
        key_ts = "websocket:t-created-at"
        history.append(key_ts, {"event": "user", "chat_id": "t-created-at", "text": "hello"})
        assert history.read(key_ts)[0]["created_at_ms"] == 1_700_000_000_000

    # Schema response
    key_schema = "websocket:t3"
    history.append(key_schema, {"event": "user", "chat_id": "t3", "text": "x"})
    out = history.build(key_schema, augment_user_media=None)
    assert out is not None
    assert out["schemaVersion"] == WEBUI_TRANSCRIPT_SCHEMA_VERSION
    assert out["sessionKey"] == key_schema
    assert len(_conversation_events(out)) == 1

    # Revision tracking across variants and appends
    key_rev = "websocket:revision"
    history.append(key_rev, {"event": "user", "chat_id": "revision", "text": "one"})
    first = history.revision(key_rev, variant={"limit": 40})
    same = history.revision(key_rev, variant={"limit": 40})
    other_variant = history.revision(key_rev, variant={"limit": 80})
    history.append(key_rev, {"event": "message", "chat_id": "revision", "text": "two"})
    changed = history.revision(key_rev, variant={"limit": 40})
    assert first is not None
    assert same == first
    assert other_variant != first
    assert changed != first


def test_markdown_image_examples_stay_literal_in_search_and_replay(tmp_path) -> None:
    image = "![logo](docs-example.svg)"
    examples = f"```markdown\n{image}\n```\n`{image}` and \\{image} beside **[docs](guide.md)**: "
    text = examples + image
    assert transcript_module.markdown_image_labels(text) == examples + "logo"

    (tmp_path / "docs-example.svg").touch()
    replay = transcript_module.rewrite_local_markdown_images(
        text, workspace_path=tmp_path, sign_path=lambda _: {"url": "/api/media/logo?sig=secret"},
    )
    assert replay == examples + "![logo](/api/media/logo?sig=secret)"
    assert transcript_module.markdown_image_labels(replay) == examples + "logo"


@pytest.mark.parametrize(("text", "expected"), [
    ('![plot](/api/media/chart(v2).png?sig=secret "title") after', "plot after"),
    ('![`v2` ![plot](inner.svg)](outer.svg)', 'v2 plot'),
    (r"![step \[1\]](folder/a\).png?sig=secret (title))", "step [1]"),
    ('![**map**][key]\n\n[key]: </api/media/a b.svg?sig=secret>\n  "title"', "map\n\n"),
    ("[pic]: a.png\n[doc]: b.md\n\n![pic] ![pic][] [doc]", "[doc]: b.md\n\npic pic [doc]"),
    ('> See ![map](\r\n> <a b.svg> "title") **here**', "> See map **here**"),
])
def test_markdown_image_search_keeps_only_the_visible_label(text: str, expected: str) -> None:
    assert transcript_module.markdown_image_labels(text) == expected


def test_stream_identity_augmentation_and_legacy_delta_folding(history, tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Phase-qualified stream identity
    for event in ("stream_end", "reasoning_end"):
        key = f"websocket:stream-identity-{event}"
        history.append(key, {"event": "user", "chat_id": f"stream-identity-{event}", "text": "question"})
        history.append(key, {
            "event": event,
            "chat_id": f"stream-identity-{event}",
            "text": "completed segment",
            "stream_id": "stream-one",
            "turn_id": "turn-one",
            "turn_seq": 2,
        })
        response = history.build(key)
        assert response is not None
        segment = next(record for record in response["events"] if record["event"] == event)
        assert segment["stream_id"] == "stream-one"
        assert segment["turn_seq"] == 2

    # Preserves optional stream_ids without mutating raw history
    for delta_event, end_event, phase in (
        ("delta", "stream_end", "answer"),
        ("reasoning_delta", "reasoning_end", "reasoning"),
    ):
        key = f"websocket:optional-stream-id-{phase}"
        history.append(key, {"event": "user", "text": "question", "turn_id": "turn-stream"})
        for stream_id in ("wire-first", "wire-second", None):
            for ev_name in (delta_event, end_event):
                history.append(key, {
                    "event": ev_name,
                    "turn_id": "turn-stream",
                    "turn_phase": phase,
                    "text": "part",
                    **({"stream_id": stream_id} if stream_id is not None else {}),
                })
        original_rows = history.read(key)
        payload = history.build(key)
        assert payload is not None
        stream_events = payload["events"][1:]
        assert [ev["event"] for ev in stream_events] == [delta_event, end_event] * 3
        assert [ev.get("stream_id") for ev in stream_events] == [
            "wire-first", "wire-first", "wire-second", "wire-second", None, None,
        ]
        assert all("stream_id" not in ev for ev in stream_events[-2:])
        assert history.read(key) == original_rows

    # Complete turn folds legacy deltas into authoritative snapshots
    for delta_event, end_event, phase in (
        ("delta", "stream_end", "answer"),
        ("reasoning_delta", "reasoning_end", "reasoning"),
    ):
        for completed_text in (None, "canonical text"):
            key = f"websocket:folded-{phase}-{completed_text is not None}"
            primary_text = completed_text or "first second last"
            rows = [
                {"event": "user", "text": "question", "turn_phase": "user", "turn_seq": 1},
                {"event": delta_event, "text": "first ", "stream_id": "primary", "turn_seq": 3},
                {"event": delta_event, "text": "second", "stream_id": "primary", "turn_seq": 4},
                {"event": "message", "kind": "progress", "text": "tool()", "turn_phase": "activity", "turn_seq": 5},
                {"event": delta_event, "text": "other", "stream_id": "secondary", "turn_seq": 6},
                {"event": delta_event, "text": " last", "stream_id": "primary", "turn_seq": 8},
                {
                    "event": end_event,
                    "stream_id": "primary",
                    "turn_seq": 9,
                    **({"text": completed_text} if completed_text is not None else {}),
                },
                {"event": end_event, "stream_id": "secondary", "turn_seq": 10},
                {"event": "turn_end", "turn_phase": "complete", "turn_seq": 11},
            ]
            for row in rows:
                history.append(key, {"turn_id": "turn-folded", "turn_phase": phase, **row})
            original_rows = history.read(key)
            stats = TranscriptReplayStats()

            payload = history.build(key, stats=stats)
            assert payload is not None
            assert stats.compacted_delta_records == 4
            ends = [ev for ev in payload["events"] if ev["event"] == end_event]
            assert [(ev["stream_id"], ev["turn_seq"], ev["text"]) for ev in ends] == [
                ("primary", 9, primary_text),
                ("secondary", 10, "other"),
            ]
            assert [ev["event"] for ev in payload["events"]] == [
                "user_message", "message", end_event, end_event, "turn_end",
            ]
            assert history.read(key) == original_rows

    # Event projection augments complete stream text only
    key_aug = "websocket:project-stream-media"
    for ev in (
        {"event": "delta", "chat_id": "project-stream-media", "text": "![plot](output.png)"},
        {"event": "stream_end", "chat_id": "project-stream-media", "text": "![plot](output.png)"},
    ):
        history.append(key_aug, ev)
    aug_payload = history.build(
        key_aug,
        augment_assistant_text=lambda text: text.replace("output.png", "/api/media/signed"),
    )
    assert aug_payload is not None
    assert [ev["text"] for ev in aug_payload["events"]] == [
        "![plot](output.png)",
        "![plot](/api/media/signed)",
    ]


def test_sqlite_pagination_default_bounds_cursor_stability_and_fork_marker(
    history, tmp_path, monkeypatch,
) -> None:
    # Paginates latest and older without overlap and keeps stable projection IDs
    key = "websocket:paged"
    _write_history_turns(history, tmp_path, monkeypatch, key, "paged", 6)

    latest = history.build(key, limit=4, direction="latest")
    assert latest is not None
    assert latest["page"]["has_more_before"] is True
    assert latest["page"]["user_message_offset"] == 4
    assert _message_contents(latest) == _numbered_turn_texts(5, 6)

    older = history.build(key, limit=4, before=latest["page"]["before_cursor"])
    assert older is not None
    assert older["page"]["user_message_offset"] == 2
    assert _message_contents(older) == _numbered_turn_texts(3, 4)

    latest_again = history.build(key, limit=4, direction="latest")
    full = history.build(key)
    assert latest_again is not None and full is not None
    assert [m["id"] for m in _conversation_events(latest_again)] == [
        m["id"] for m in _conversation_events(latest)
    ]
    full_ids_by_content = {m["content"]: m["id"] for m in _conversation_events(full)}
    assert [full_ids_by_content[m["content"]] for m in _conversation_events(latest)] == [
        m["id"] for m in _conversation_events(latest)
    ]

    # Missing page query uses bounded default
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.transcript._DEFAULT_TRANSCRIPT_PAGE_LIMIT", 4)
        key_default = "websocket:bounded-default"
        for idx in range(1, 5):
            _append_numbered_turn(history, key_default, "bounded-default", idx)
        bounded = history.build(key_default)
        assert bounded is not None
        assert _message_contents(bounded) == _numbered_turn_texts(3, 4)
        assert bounded["page"]["has_more_before"] is True
        assert bounded["page"]["loaded_event_count"] == 6

    # Page cursor survives appends after latest page
    key_cursor = "websocket:stable-cursor"
    _write_history_turns(history, tmp_path, monkeypatch, key_cursor, "stable-cursor", 7)
    latest_c = history.build(key_cursor, limit=4, direction="latest")
    assert latest_c is not None
    cursor = latest_c["page"]["before_cursor"]
    assert cursor
    assert _message_contents(latest_c) == _numbered_turn_texts(6, 7)
    for idx in range(8, 13):
        _append_numbered_turn(history, key_cursor, "stable-cursor", idx)
    older_c = history.build(key_cursor, limit=4, before=cursor)
    assert older_c is not None
    assert _message_contents(older_c) == _numbered_turn_texts(4, 5)

    # Fork boundary from marker
    key_fork = "websocket:fork"
    for ev in (
        {"event": "user", "chat_id": "fork", "text": "round1"},
        {"event": "message", "chat_id": "fork", "text": "answer1"},
        {
            "event": "model_request",
            "chat_id": "fork",
            "request_id": "request",
            "run_id": "run",
            "sequence": 2,
            "phase": "completed",
            "round_usages": [],
        },
        {"event": "fork_marker"},
        {"event": "user", "chat_id": "fork", "text": "new branch"},
    ):
        history.append(key_fork, ev)
    fork_out = history.build(key_fork)
    assert fork_out is not None
    assert [m["content"] for m in _conversation_events(fork_out)] == ["round1", "answer1", "new branch"]
    assert fork_out["fork_boundary_event_index"] == 2
    modern = history.build(key_fork, include_model_requests=True)
    assert modern is not None
    assert modern["fork_boundary_event_index"] == 3


def test_compaction_reason_and_model_request_persist_across_sqlite_reload(history, tmp_path) -> None:
    from nanobot.events import ModelRequestEvent
    from nanobot.providers.base import LLMUsage
    from nanobot.session.manager import SessionManager
    from nanobot.webui.outbound_wire import project_notification

    for reason in (None, "idle", "context_pressure", "manual", "provider_native"):
        chat_id = f"compaction-reason-{reason}"
        key = f"websocket:{chat_id}"
        history.append(key, {"event": "user", "chat_id": chat_id, "text": "first"})
        compaction = {
            "event": "context_compaction",
            "chat_id": chat_id,
            "compaction_id": "compact-one",
            "phase": "succeeded",
            "turn_id": "turn-one",
            "turn_seq": 1,
            **({"reason": reason} if reason is not None else {}),
        }
        history.append(key, compaction)
        history.append(key, {"event": "turn_end", "chat_id": chat_id})
        _append_numbered_turn(history, key, chat_id, 2)
        reopened = SessionManager(tmp_path)

        def build(k=key, mgr=reopened, **kwargs):
            return mgr.project_history(
                k,
                lambda snapshot: transcript_module.build_webui_thread_response(k, history=snapshot, **kwargs),
            )

        latest = build(limit=2, direction="latest")
        assert latest is not None
        older = build(limit=2, before=latest["page"]["before_cursor"])
        assert older is not None
        [replayed] = [ev for ev in older["events"] if ev["event"] == "context_compaction"]
        assert {field: replayed[field] for field in compaction} == compaction
        if reason is None:
            assert "reason" not in replayed

    for phase in ("started", "completed", "failed", "cancelled"):
        for measured in (False, True):
            chat_id = f"requests-{phase}-{measured}"
            key = f"websocket:{chat_id}"
            history.append(key, {"event": "user", "chat_id": chat_id, "text": "hello"})
            usage = LLMUsage.reported(input_tokens=12, output_tokens=3)
            projection = project_notification(
                chat_id,
                ModelRequestEvent(
                    request_id="request",
                    run_id="run",
                    sequence=2,
                    phase=phase,
                    usage=usage,
                    round_usages=(usage,) * 10,
                    context_window_tokens=32000,
                    request_usage=usage if measured else None,
                    response_input_ids=("input-1", "input-2") if phase == "started" else (),
                ),
            )
            assert projection is not None
            assert projection.persistence == "turn_activity"
            assert projection.deliver_offline
            record = {**projection.payload, "turn_id": "turn", "turn_seq": 2}
            history.append(key, record)
            reopened = SessionManager(tmp_path)
            response = reopened.project_history(
                key,
                lambda snapshot, k=key: transcript_module.build_webui_thread_response(
                    k, history=snapshot, include_model_requests=True,
                ),
            )
            assert response is not None
            [ev] = [e for e in response["events"] if e["event"] == "model_request"]
            assert {field: ev[field] for field in record} == record
            if phase == "started":
                assert ev["response_input_ids"] == ["input-1", "input-2"]
            else:
                assert "response_input_ids" not in ev
            assert len(ev["round_usages"]) == 8
            assert ev["usage"] == usage.to_turn_dict()


def test_deferred_trace_details_structured_errors_and_many_short_rows(
    history, tmp_path, monkeypatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Large trace deferred & resolved (both with and without trailing assistant message)
    trace = f'exec({json.dumps({"command": "x" * 40_000})})'
    for chat_id, include_done in (("deferred-trace", True), ("event-trace-fallback", False)):
        key = f"websocket:{chat_id}"
        events = [
            {"event": "user", "chat_id": chat_id, "text": "run it"},
            {"event": "message", "chat_id": chat_id, "kind": "progress", "text": trace},
            *([{"event": "message", "chat_id": chat_id, "text": "done"}] if include_done else []),
            {"event": "turn_end", "chat_id": chat_id},
        ]
        for ev in events:
            history.append(key, ev)
        payload = history.build(key, limit=40, direction="latest") if include_done else history.build(key)
        assert payload is not None
        if not include_done:
            assert "messages" not in payload
            assert payload["projection"] == "events"
        trace_ev = next(ev for ev in payload["events"] if ev.get("kind") == "progress")
        assert trace_ev["text"] == "exec(…)"
        assert trace_ev["trace_detail"]["bytes"] > 32 * 1024
        if not include_done:
            assert trace_ev["trace_detail"]["traceCount"] == 1
        assert len(json.dumps(payload)) < len(trace)
        detail = history.trace(key, trace_ev["trace_detail"]["ref"])
        assert detail is not None
        assert detail["message_id"] == trace_ev["projection_id"]
        assert detail["events"][0]["text"] == trace
        assert "trace_detail" not in detail["events"][0]

    # Active trace details match compacted event page
    for delta_event, end_event in (("reasoning_delta", "reasoning_end"), ("delta", "stream_end")):
        key = f"websocket:legacy-active-traces-{delta_event}"
        traces = [f'exec({json.dumps({"command": label * 40_000})})' for label in ("A", "B")]
        for rec in (
            {"event": "user", "text": "run it"},
            {"event": delta_event, "text": "first "},
            {"event": delta_event, "text": "second"},
            {"event": end_event},
            {"event": "message", "kind": "progress", "text": traces[0]},
            {"event": "message", "text": "between tools"},
            {"event": "message", "kind": "progress", "text": traces[1]},
            {"event": "message", "text": "done"},
            {"event": "turn_end"},
        ):
            history.append(key, rec)
        original_rows = history.read(key)
        payload = history.build(key, limit=40, direction="latest")
        assert payload is not None
        trace_events = [ev for ev in payload["events"] if ev.get("kind") == "progress"]
        assert len(trace_events) == 2
        for ev, expected_trace in zip(trace_events, traces, strict=True):
            detail = history.trace(key, ev["trace_detail"]["ref"])
            assert detail is not None
            assert detail["message_id"] == ev["projection_id"]
            assert detail["events"][0]["text"] == expected_trace
        assert history.read(key) == original_rows

    # Large structured trace error bounded and resolved
    key_err = "websocket:deferred-trace-error"
    full_error = "failure: " + "界" * 40_000
    for ev in (
        {"event": "user", "chat_id": "deferred-trace-error", "text": "run it"},
        {
            "event": "message",
            "chat_id": "deferred-trace-error",
            "kind": "progress",
            "text": 'exec({"command":"false"})',
            "tool_events": [{
                "phase": "error",
                "call_id": "call-exec",
                "name": "exec",
                "error": full_error,
            }],
        },
        {"event": "message", "chat_id": "deferred-trace-error", "text": "done"},
        {"event": "turn_end", "chat_id": "deferred-trace-error"},
    ):
        history.append(key_err, ev)
    err_payload = history.build(key_err, limit=40, direction="latest")
    assert err_payload is not None
    err_trace = next(ev for ev in err_payload["events"] if ev.get("kind") == "progress")
    assert len(json.dumps(err_trace).encode("utf-8")) < 4_096
    err_detail = history.trace(key_err, err_trace["trace_detail"]["ref"])
    assert err_detail is not None
    assert err_detail["events"][0]["tool_events"][0]["error"] == full_error

    # Many short trace rows bounded and resolved
    key_many = "websocket:deferred-many-traces"
    trace_count = 2_000
    rows = [
        {"event": "user", "chat_id": "deferred-many-traces", "text": "run many tools"},
        *(
            {
                "event": "message",
                "chat_id": "deferred-many-traces",
                "kind": "progress",
                "text": f"tool_{index}(value)",
            }
            for index in range(trace_count)
        ),
        {"event": "message", "chat_id": "deferred-many-traces", "text": "done"},
        {"event": "turn_end", "chat_id": "deferred-many-traces"},
    ]
    history.sessions.append_history(
        key_many,
        [fact_from_record({**row, "created_at_ms": 1_700_000_000_000}) for row in rows],
    )
    many_payload = history.build(key_many, limit=40, direction="latest")
    assert many_payload is not None
    many_trace = next(ev for ev in many_payload["events"] if ev.get("kind") == "progress")
    assert many_trace["trace_detail"]["traceCount"] == trace_count
    assert len(json.dumps(many_trace).encode("utf-8")) < 4_096
    many_detail = history.trace(key_many, many_trace["trace_detail"]["ref"])
    assert many_detail is not None
    assert len(many_detail["events"]) == trace_count
    assert many_detail["events"][0]["text"] == "tool_0(value)"
    assert many_detail["events"][-1]["text"] == f"tool_{trace_count - 1}(value)"


def test_summary_receipts_and_oversized_turn_slicing(history, tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Summary receipts preserve holes and turn membership
    for with_model_requests in (False, True):
        key = f"websocket:summary-receipts-{with_model_requests}"
        history.append(key, {"event": "user", "text": "run tools", "turn_id": "turn-T", "turn_seq": 1})
        members = [("turn-T", 3), ("turn-T", 4), ("turn-U", 2), ("turn-T", 8)]
        for turn_id, sequence in members:
            history.append(key, {
                "event": "message",
                "kind": "progress",
                "text": f'exec({"x" * 10_000})',
                "turn_id": turn_id,
                "turn_seq": sequence,
                "turn_phase": "activity",
            })
            if with_model_requests and (turn_id, sequence) == ("turn-T", 4):
                history.append(key, {
                    "event": "model_request",
                    "turn_id": "turn-T",
                    "turn_seq": 5,
                    "request_id": "request-one",
                    "run_id": "run-one",
                    "sequence": 2,
                    "phase": "completed",
                    "usage": {"prompt_tokens": 100, "completion_tokens": 10},
                })
        history.append(key, {"event": "turn_end", "turn_id": "turn-T", "turn_seq": 9})
        original_rows = history.read(key)

        payload = history.build(key, include_model_requests=True)
        assert payload is not None
        assert len(payload["events"]) == 3 + int(with_model_requests)
        if with_model_requests:
            request = payload["events"][2]
            assert (request["event"], request["turn_seq"], request["usage"]["prompt_tokens"]) == (
                "model_request", 5, 100,
            )
            legacy = history.build(key)
            assert legacy is not None
            assert len(legacy["events"]) == 3
        summary = payload["events"][1]
        assert summary["trace_detail"]["traceCount"] == len(members)
        assert summary["projection_receipts"] == [
            {"turn_id": "turn-T", "ranges": [[3, 4], [8, 8]]},
            {"turn_id": "turn-U", "ranges": [[2, 2]]},
        ]
        assert (summary["turn_id"], summary["turn_seq"]) == members[0]
        detail = history.trace(key, summary["trace_detail"]["ref"])
        assert detail is not None
        assert [(ev["turn_id"], ev["turn_seq"]) for ev in detail["events"]] == members
        assert history.read(key) == original_rows

    # Single oversized turn bounded and marked
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.transcript._MAX_TRANSCRIPT_PAGE_RECORDS", 5)
        mp.setattr("nanobot.webui.transcript._MAX_TRANSCRIPT_PAGE_BYTES", 1_200)
        key_over = "websocket:oversized-turn"
        history.append(key_over, {"event": "user", "chat_id": "oversized-turn", "text": "question"})
        for idx in range(20):
            history.append(key_over, {
                "event": "message",
                "chat_id": "oversized-turn",
                "kind": "progress",
                "text": f"progress {idx} " + ("x" * 160),
            })
        history.append(key_over, {"event": "message", "chat_id": "oversized-turn", "text": "final answer"})
        history.append(key_over, {"event": "turn_end", "chat_id": "oversized-turn"})
        stats = TranscriptReplayStats()
        latest = history.build(key_over, stats=stats)
        assert latest is not None
        assert stats.selected_records <= 5
        assert stats.source_bytes <= 1_200
        assert stats.capped_by_records is True
        assert stats.capped_by_bytes is True
        assert stats.truncated_oversized_turn is True
        assert latest["page"]["truncated_oversized_turn"] is True
        assert latest["page"]["record_range"] == {"turn": 0, "start": 18, "end": 23}
        assert _message_contents(latest) == ["final answer"]

    # Sliced turn keeps full trace details inline
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.transcript._MAX_TRANSCRIPT_PAGE_RECORDS", 6)
        mp.setattr("nanobot.webui.transcript._MAX_TRANSCRIPT_PAGE_BYTES", 1_000_000)
        key_slice = "websocket:truncated-trace-detail"
        history.append(key_slice, {"event": "user", "chat_id": "truncated-trace-detail", "text": "question"})
        for prefix in ("first", "second"):
            for idx in range(4):
                history.append(key_slice, {
                    "event": "message",
                    "chat_id": "truncated-trace-detail",
                    "kind": "progress",
                    "text": f"{prefix}_{idx}({('x' * 12_000)})",
                })
            if prefix == "first":
                history.append(key_slice, {
                    "event": "message",
                    "chat_id": "truncated-trace-detail",
                    "text": "intermediate",
                })
        history.append(key_slice, {"event": "message", "chat_id": "truncated-trace-detail", "text": "done"})
        history.append(key_slice, {"event": "turn_end", "chat_id": "truncated-trace-detail"})
        sliced = history.build(key_slice, limit=40, direction="latest")
        assert sliced is not None
        assert sliced["page"]["truncated_oversized_turn"] is True
        traces = [ev for ev in sliced["events"] if ev.get("kind") == "progress"]
        assert [ev["text"] for ev in traces] == [f"second_{idx}({('x' * 12_000)})" for idx in range(4)]
        assert all("trace_detail" not in ev for ev in traces)


def test_turn_completion_pending_tool_tail_and_active_registry(history, tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Completed message tool tail is not pending
    key_cron = "websocket:cron-tail"
    turn_id = "cron:job:run"
    for ev in (
        {
            "event": "message",
            "chat_id": "cron-tail",
            "text": 'message({"content":"Cron test"})',
            "kind": "tool_hint",
            "tool_events": [{
                "phase": "start",
                "call_id": "call-message",
                "name": "message",
                "arguments": {"content": "Cron test"},
            }],
            "turn_id": turn_id,
            "turn_phase": "activity",
            "turn_seq": 5,
        },
        {
            "event": "message",
            "chat_id": "cron-tail",
            "text": "Cron test",
            "source": {"kind": "cron", "label": "one-min-test"},
            "turn_id": turn_id,
            "turn_phase": "answer",
            "turn_seq": 6,
        },
        {
            "event": "message",
            "chat_id": "cron-tail",
            "text": "",
            "kind": "progress",
            "tool_events": [{
                "phase": "end",
                "call_id": "call-message",
                "name": "message",
                "arguments": {"content": "Cron test"},
                "result": "ok",
            }],
            "turn_id": turn_id,
            "turn_phase": "activity",
            "turn_seq": 7,
        },
        {
            "event": "turn_end",
            "chat_id": "cron-tail",
            "turn_id": turn_id,
            "turn_phase": "complete",
            "turn_seq": 8,
        },
    ):
        history.append(key_cron, ev)
    cron_out = history.build(key_cron)
    assert cron_out is not None
    assert cron_out["has_pending_tool_calls"] is False
    assert cron_out["completed_turn_ids"] == [turn_id]
    assert cron_out["events"][-2]["kind"] == "progress"
    assert _conversation_events(cron_out)[-1]["content"] == "Cron test"

    # Unfinished tool tail marked pending
    key_active = "websocket:active-tail"
    history.append(key_active, {
        "event": "message",
        "chat_id": "active-tail",
        "text": 'exec({"command":"date"})',
        "kind": "tool_hint",
    })
    active_out = history.build(key_active)
    assert active_out is not None
    assert active_out["has_pending_tool_calls"] is True
    assert active_out["completed_turn_ids"] == []

    # Active registry without transcript
    reg_out = history.build(
        "websocket:active-without-transcript",
        active_turn_started_at=1_700_000_000.0,
        active_turn_id="turn-active",
    )
    assert reg_out is not None
    assert reg_out["events"] == []
    assert reg_out["completed_turn_ids"] == []
    assert reg_out["has_pending_tool_calls"] is True
    assert reg_out["active_turn_id"] == "turn-active"

    # Explicit completion without assistant row
    key_empty = "websocket:empty-answer"
    history.append(key_empty, {"event": "user", "chat_id": "empty-answer", "text": "stop", "turn_id": "turn-empty-answer"})
    history.append(key_empty, {"event": "turn_end", "chat_id": "empty-answer", "turn_id": "turn-empty-answer"})
    empty_out = history.build(key_empty)
    assert empty_out is not None
    assert _conversation_events(empty_out)[-1]["role"] == "user"
    assert empty_out["has_pending_tool_calls"] is False
    assert empty_out["completed_turn_ids"] == ["turn-empty-answer"]

    # Incomplete turn with ambiguous session match stays pending
    key_ambig = "websocket:ambiguous-incomplete"
    history.append(key_ambig, {"event": "user", "chat_id": "ambiguous-incomplete", "text": "repeat", "turn_id": "turn-ambiguous"})
    history.append(key_ambig, {
        "event": "turn_end",
        "chat_id": "ambiguous-incomplete",
        "turn_id": "turn-ambiguous",
        "transcript_incomplete": True,
    })
    ambig_out = history.build(
        key_ambig,
        session_messages=[
            {"role": "user", "content": "repeat"},
            {"role": "assistant", "content": "first answer"},
            {"role": "user", "content": "repeat"},
            {"role": "assistant", "content": "second answer"},
        ],
    )
    assert ambig_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(ambig_out)] == [("user", "repeat")]
    assert ambig_out["completed_turn_ids"] == []
    assert ambig_out["has_pending_tool_calls"] is True

    # Later completion does not hide older incomplete turn
    key_older = "websocket:older-incomplete"
    for ev in (
        {"event": "user", "text": "first", "turn_id": "turn-first"},
        {"event": "turn_end", "turn_id": "turn-first", "transcript_incomplete": True},
        {"event": "user", "text": "second", "turn_id": "turn-second"},
        {"event": "message", "text": "second answer", "turn_id": "turn-second"},
        {"event": "turn_end", "turn_id": "turn-second"},
    ):
        history.append(key_older, {"chat_id": "older-incomplete", **ev})
    older_out = history.build(key_older)
    assert older_out is not None
    assert older_out["completed_turn_ids"] == ["turn-second"]
    assert older_out["has_pending_tool_calls"] is True

    # Active registry does not hide newer queued turn
    key_queued = "websocket:queued-tail"
    for ev in (
        {"event": "user", "text": "first", "turn_id": "turn-old"},
        {"event": "message", "text": "done", "turn_id": "turn-old"},
        {"event": "turn_end", "turn_id": "turn-old"},
        {"event": "user", "text": "queued next", "turn_id": "turn-new"},
    ):
        history.append(key_queued, {"chat_id": "queued-tail", **ev})
    queued_out = history.build(
        key_queued,
        active_turn_started_at=1_700_000_000.0,
        active_turn_id="turn-old",
    )
    assert queued_out is not None
    assert queued_out["has_pending_tool_calls"] is True


def test_legacy_session_backfill_and_complete_fast_path(history, tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Restores session users for legacy transcript
    key_legacy = "websocket:legacy-users"
    for ev in (
        {"event": "message", "chat_id": "legacy-users", "text": "assistant one"},
        {"event": "turn_end", "chat_id": "legacy-users"},
        {"event": "message", "chat_id": "legacy-users", "text": "assistant two"},
        {"event": "turn_end", "chat_id": "legacy-users"},
    ):
        history.append(key_legacy, ev)
    legacy_out = history.build(
        key_legacy,
        session_messages=[
            {"role": "user", "content": "prompt one", "timestamp": "2026-06-02T10:00:00"},
            {"role": "assistant", "content": "assistant one"},
            {"role": "user", "content": "prompt two", "timestamp": "2026-06-02T10:01:00"},
            {"role": "assistant", "content": "assistant two"},
        ],
    )
    assert legacy_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(legacy_out)] == [
        ("user", "prompt one"),
        ("assistant", "assistant one"),
        ("user", "prompt two"),
        ("assistant", "assistant two"),
    ]

    # Complete transcript does not load session messages
    key_fast = "websocket:complete-fast-path"
    for ev in (
        {"event": "user", "chat_id": "complete-fast-path", "text": "question"},
        {"event": "message", "chat_id": "complete-fast-path", "text": "answer"},
        {"event": "turn_end", "chat_id": "complete-fast-path"},
    ):
        history.append(key_fast, ev)

    def fail_if_loaded() -> list[dict]:
        raise AssertionError("complete transcripts must not read canonical session history")

    fast_out = history.build(key_fast, limit=4, direction="latest", session_messages_loader=fail_if_loaded)
    assert fast_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(fast_out)] == [
        ("user", "question"),
        ("assistant", "answer"),
    ]

    # Lazy legacy recovery loads session and builds backfill turns once
    key_lazy = "websocket:lazy-legacy-recovery"
    history.append(key_lazy, {"event": "message", "chat_id": "lazy-legacy-recovery", "text": "answer"})
    history.append(key_lazy, {
        "event": "turn_end",
        "chat_id": "lazy-legacy-recovery",
        "transcript_incomplete": True,
    })
    loader_calls = 0
    backfill_calls = 0
    original_backfill = transcript_module._session_backfill_turns

    def load_session_messages() -> list[dict]:
        nonlocal loader_calls
        loader_calls += 1
        return [{"role": "user", "content": "question"}, {"role": "assistant", "content": "answer"}]

    def track_backfill(session_key: str, session_messages: list[dict]):
        nonlocal backfill_calls
        backfill_calls += 1
        return original_backfill(session_key, session_messages)

    with monkeypatch.context() as mp:
        mp.setattr(transcript_module, "_session_backfill_turns", track_backfill)
        lazy_out = history.build(key_lazy, session_messages_loader=load_session_messages)
    assert lazy_out is not None
    assert loader_calls == 1
    assert backfill_calls == 1
    assert [(m["role"], m["content"]) for m in _conversation_events(lazy_out)] == [
        ("user", "question"),
        ("assistant", "answer"),
    ]
    assert lazy_out["has_pending_tool_calls"] is False

    # Restores session users without duplicating new transcript users
    key_mixed = "websocket:mixed-users"
    for ev in (
        {"event": "message", "chat_id": "mixed-users", "text": "old assistant"},
        {"event": "turn_end", "chat_id": "mixed-users"},
        {"event": "user", "chat_id": "mixed-users", "text": "new prompt"},
        {"event": "message", "chat_id": "mixed-users", "text": "new assistant"},
        {"event": "turn_end", "chat_id": "mixed-users"},
    ):
        history.append(key_mixed, ev)
    mixed_out = history.build(
        key_mixed,
        session_messages=[
            {"role": "user", "content": "old prompt"},
            {"role": "assistant", "content": "old assistant"},
            {"role": "user", "content": "new prompt"},
            {"role": "assistant", "content": "new assistant"},
        ],
    )
    assert mixed_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(mixed_out)] == [
        ("user", "old prompt"),
        ("assistant", "old assistant"),
        ("user", "new prompt"),
        ("assistant", "new assistant"),
    ]

    # Backfills legacy SSE-only transcripts
    key_sse = "websocket:t-legacy"
    for ev in (
        {"event": "delta", "chat_id": "t-legacy", "text": "first answer"},
        {"event": "stream_end", "chat_id": "t-legacy"},
        {"event": "turn_end", "chat_id": "t-legacy"},
        {"event": "message", "chat_id": "t-legacy", "text": "second answer"},
        {"event": "turn_end", "chat_id": "t-legacy"},
    ):
        history.append(key_sse, ev)
    sse_out = history.build(
        key_sse,
        session_messages=[
            {"role": "user", "content": "first question"},
            {"role": "assistant", "content": "first answer"},
            {"role": "user", "content": "second question"},
            {"role": "assistant", "content": "second answer"},
        ],
    )
    assert sse_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(sse_out)] == [
        ("user", "first question"),
        ("assistant", "first answer"),
        ("user", "second question"),
        ("assistant", "second answer"),
    ]

    # Does not duplicate existing user transcript
    key_curr = "websocket:t-current"
    for ev in (
        {"event": "user", "chat_id": "t-current", "text": "already stored"},
        {"event": "message", "chat_id": "t-current", "text": "answer"},
        {"event": "turn_end", "chat_id": "t-current"},
    ):
        history.append(key_curr, ev)
    curr_out = history.build(key_curr, session_messages=[{"role": "user", "content": "already stored"}])
    assert curr_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(curr_out)] == [
        ("user", "already stored"),
        ("assistant", "answer"),
    ]

    # Does not misalign when session only has transcript tail
    key_tail = "websocket:t-tail"
    for ev in (
        {"event": "message", "chat_id": "t-tail", "text": "old answer"},
        {"event": "turn_end", "chat_id": "t-tail"},
        {"event": "message", "chat_id": "t-tail", "text": "tail answer"},
        {"event": "turn_end", "chat_id": "t-tail"},
    ):
        history.append(key_tail, ev)
    tail_out = history.build(
        key_tail,
        session_messages=[
            {"role": "user", "content": "tail question"},
            {"role": "assistant", "content": "tail answer"},
        ],
    )
    assert tail_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(tail_out)] == [
        ("assistant", "old answer"),
        ("user", "tail question"),
        ("assistant", "tail answer"),
    ]

    # Backfill skips internal subagent results
    key_sub = "websocket:t-subagent"
    for ev in (
        {"event": "message", "chat_id": "t-subagent", "text": "summary one"},
        {"event": "turn_end", "chat_id": "t-subagent"},
        {"event": "message", "chat_id": "t-subagent", "text": "summary two"},
        {"event": "turn_end", "chat_id": "t-subagent"},
    ):
        history.append(key_sub, ev)
    legacy_raw = (
        "[Subagent 'legacy' completed successfully]\n\n"
        "Task: t\n\n"
        "Result:\nr\n\n"
        "Summarize this naturally for the user."
    )
    sub_out = history.build(
        key_sub,
        session_messages=[
            {"role": "user", "content": legacy_raw},
            {"role": "assistant", "content": "summary one"},
            {
                "role": "user",
                "content": "marked result",
                HIDDEN_HISTORY_META: {"kind": "subagent_result", "subagent_task_id": "sub-1"},
            },
            {"role": "assistant", "content": "summary two"},
        ],
    )
    assert sub_out is not None
    assert [(m["role"], m["content"]) for m in _conversation_events(sub_out)] == [
        ("assistant", "summary one"),
        ("assistant", "summary two"),
    ]


def test_shell_output_formatting_reload_and_canonical_command_identity(history, tmp_path) -> None:
    from nanobot.session.manager import SessionManager

    # Recorded shell output survives reload and paging without loading model history
    key = "websocket:shell-output"
    output = "Path\n----\n  __pycache__\n```mermaid\nflowchart LR\n```\n![preview](local.png)\n"
    history.append(key, {"event": "user", "text": "!pwd", "turn_id": "shell-turn"})
    history.append(key, {"event": "message", "text": output, "render_as": "text", "turn_id": "shell-turn"})
    history.append(key, {"event": "turn_end", "turn_id": "shell-turn"})
    _append_numbered_turn(history, key, "shell-output", 2)
    reopened = SessionManager(tmp_path)

    def fail_if_loaded():
        pytest.fail("Recorded output formatting must not load model history")

    def build(**kwargs):
        return reopened.project_history(
            key,
            lambda snapshot: transcript_module.build_webui_thread_response(
                key,
                history=snapshot,
                session_messages_loader=fail_if_loaded,
                augment_assistant_text=lambda text: text.replace("local.png", "/api/media/signed"),
                **kwargs,
            ),
        )

    latest = build(limit=2, direction="latest")
    older = build(limit=2, before=latest["page"]["before_cursor"])
    [answer] = [ev for ev in older["events"] if ev["event"] == "message"]
    assert answer["text"] == output
    assert answer["render_as"] == "text"
    assert history.read(key)[1]["text"] == output
    assert history.read(key)[1]["render_as"] == "text"

    # Existing shell output uses canonical _command identity rather than bang prefix
    for command in (True, False):
        key_cmd = f"websocket:existing-shell-output-{command}"
        cmd_output = "Path\n----\n__pycache__"
        history.append(key_cmd, {"event": "user", "text": "!pwd", "turn_id": "shell-turn"})
        history.append(key_cmd, {"event": "message", "text": cmd_output, "turn_id": "shell-turn"})
        history.append(key_cmd, {"event": "turn_end", "turn_id": "shell-turn"})
        messages = [
            {
                "role": "user",
                "content": "/__shell pwd" if command else "!pwd",
                "webui_turn_id": "shell-turn",
                "_command": command,
            },
            {"role": "assistant", "content": cmd_output, "_command": command},
        ]
        response = history.build(key_cmd, session_messages=messages)
        [ans] = [ev for ev in response["events"] if ev["event"] == "message"]
        assert ans["text"] == cmd_output
        assert ans.get("render_as") == ("text" if command else None)
        assert history.read(key_cmd)[1]["text"] == cmd_output
        assert messages[1]["content"] == cmd_output
