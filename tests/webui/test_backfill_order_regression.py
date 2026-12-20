import pytest

from nanobot.webui.transcript import TranscriptReplayStats


def _paged_events(history, key, messages):
    pages = [history.build(key, limit=10, session_messages_loader=lambda: messages)]
    assert pages[0]["page"]["truncated_oversized_turn"]
    while pages[-1]["page"]["has_more_before"]:
        pages.append(history.build(key, limit=10, before=pages[-1]["page"]["before_cursor"],
                                   session_messages_loader=lambda: messages))
        assert len(pages) < 30
    events = [event for page in reversed(pages) for event in page["events"]]
    assert len({event["projection_id"] for event in events}) == len(events)
    return events


def test_grouped_backfill_keeps_response_input_order_in_page_and_index(history, tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    key = "websocket:backfill-order"
    ids = ["input:first", "input:second", "input:third"]
    messages = [
        {"role": "user", "content": name, "input_id": input_id}
        for name, input_id in zip(("first", "second", "third"), ids)
    ] + [{"role": "assistant", "content": "answer"}]
    history.append(key, {"event": "user", "text": "second", "input_id": ids[1]})
    history.append(key, {"event": "message", "text": "answer", "response_input_ids": ids})
    history.append(key, {"event": "turn_end"})
    def loader():
        return messages
    index = history.prompts(key, session_messages_loader=loader)
    stats = TranscriptReplayStats()
    page = history.build(key, limit=1, session_messages_loader=loader, stats=stats)
    users = [event for event in page["events"] if event["event"] == "user_message"]
    assert [event["text"] for event in users] == ["first", "second", "third"]
    assert [prompt["inputId"] for prompt in index] == ids
    assert [prompt["id"] for prompt in index] == [event["projection_id"] for event in users]
    assert stats.parsed_records < 10


def test_identity_backfill_is_not_repeated_by_legacy_answer_matching(history, tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    key = "websocket:backfill-duplicate"
    messages = [
        {"role": "user", "content": "question", "input_id": "input:one"},
        {"role": "assistant", "content": "answer"},
    ]
    history.append(key, {"event": "message", "text": "answer"})
    history.append(key, {"event": "turn_end"})
    history.append(key, {"event": "message", "text": "answer", "response_input_ids": ["input:one"]})
    history.append(key, {"event": "turn_end"})
    def loader():
        return messages
    index = history.prompts(key, session_messages_loader=loader)
    page = history.build(key, limit=10, session_messages_loader=loader)
    users = [event for event in page["events"] if event["event"] == "user_message"]
    assert [prompt["inputId"] for prompt in index] == ["input:one"]
    assert [event["text"] for event in users] == ["question"]
    assert index[0]["id"] == users[0]["projection_id"]
    latest = history.build(key, limit=1, session_messages_loader=loader)
    older = history.build(key, limit=1, before=latest["page"]["before_cursor"], session_messages_loader=loader)
    paged_users = [event for part in (older, latest) for event in part["events"] if event["event"] == "user_message"]
    assert [event["projection_id"] for event in paged_users] == [index[0]["id"]]


def test_empty_response_inputs_do_not_use_legacy_answer_matching(history, tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    key = "websocket:empty-response-inputs"
    messages = [
        {"role": "user", "content": "question", "input_id": "input:one"},
        {"role": "assistant", "content": "answer"},
    ]
    history.append(key, {"event": "message", "text": "answer", "response_input_ids": []})
    history.append(key, {"event": "turn_end"})
    history.append(key, {"event": "message", "text": "answer"})
    history.append(key, {"event": "turn_end"})

    def loader():
        return messages

    index = history.prompts(key, session_messages_loader=loader)
    page = history.build(key, limit=10, session_messages_loader=loader)
    users = [event for event in page["events"] if event["event"] == "user_message"]
    assert [prompt["inputId"] for prompt in index] == ["input:one"]
    assert [event["projection_id"] for event in users] == [index[0]["id"]]
    latest = history.build(key, limit=1, session_messages_loader=loader)
    older = history.build(key, limit=1, before=latest["page"]["before_cursor"], session_messages_loader=loader)
    assert not [event for event in older["events"] if event["event"] == "user_message"]
    assert [event["projection_id"] for event in latest["events"] if event["event"] == "user_message"] == [index[0]["id"]]


@pytest.mark.parametrize("budget", [1, 5])
def test_fragmented_turn_preserves_backfill_order_across_reference_anchors(history, tmp_path, monkeypatch, budget):
    from nanobot.webui import transcript
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    monkeypatch.setattr(transcript, "_MAX_TRANSCRIPT_PAGE_RECORDS", budget)
    key = "websocket:truncated-backfill"
    ids = ["input:a", "input:b", "input:c"]
    messages = [{"role": "user", "content": text, "input_id": ident}
                for text, ident in zip(("A", "B", "C"), ids)]
    history.append(key, {"event": "user", "text": "B", "input_id": ids[1]})
    history.append(key, {"event": "message", "text": "first", "response_input_ids": ids[:2]})
    for i in range(12):
        history.append(key, {"event": "message", "kind": "tool_hint", "text": str(i)})
    history.append(key, {"event": "message", "text": "last", "response_input_ids": ids[2:]})
    history.append(key, {"event": "turn_end"})
    index = history.prompts(key, session_messages_loader=lambda: messages)
    events = _paged_events(history, key, messages)
    users = [event for event in events if event["event"] == "user_message"]
    assert [event["text"] for event in users] == ["A", "B", "C"]
    assert [event["projection_id"] for event in users] == [prompt["id"] for prompt in index]
    for prompt in index:
        page = history.build(key, after=prompt["cursor"], session_messages_loader=lambda: messages)
        assert prompt["id"] in [event["projection_id"] for event in page["events"]]


def test_older_pages_recover_inputs_whose_references_are_outside_latest_page(history, tmp_path, monkeypatch):
    from nanobot.webui import transcript
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    monkeypatch.setattr(transcript, "_MAX_TRANSCRIPT_PAGE_RECORDS", 4)
    key = "websocket:truncated-no-reference"
    messages = [{"role": "user", "content": "A", "input_id": "a"}]
    history.append(key, {"event": "user", "text": "B", "input_id": "b"})
    history.append(key, {"event": "message", "text": "old", "response_input_ids": ["a", "b"]})
    for i in range(10):
        history.append(key, {"event": "message", "kind": "tool_hint", "text": str(i)})
    history.append(key, {"event": "message", "text": "new"})
    history.append(key, {"event": "turn_end"})
    index = history.prompts(key, session_messages_loader=lambda: messages)
    events = _paged_events(history, key, messages)
    users = [event for event in events if event["event"] == "user_message"]
    assert [event["text"] for event in users] == ["A", "B"]
    assert [event["projection_id"] for event in users] == [prompt["id"] for prompt in index]


def test_completed_stream_compaction_and_record_pages_keep_shared_backfill_anchor(history, tmp_path, monkeypatch):
    from nanobot.webui import transcript

    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    key = "websocket:stream-anchor"
    ids = ["input:a", "input:b", "input:c"]
    messages = [{"role": "user", "content": text, "input_id": ident}
                for text, ident in zip(("A", "B", "C"), ids)]
    history.append(key, {"event": "user", "text": "B", "input_id": ids[1]})
    history.append(key, {"event": "message", "text": "answer", "response_input_ids": ids})
    for i in range(10):
        history.append(key, {"event": "message", "kind": "tool_hint", "text": str(i)})
    for text in ("one", "two", "three"):
        history.append(key, {"event": "delta", "text": text})
    history.append(key, {"event": "stream_end", "text": "onetwothree"})
    history.append(key, {"event": "turn_end"})

    def loader():
        return messages
    index = history.prompts(key, session_messages_loader=loader)
    stats = TranscriptReplayStats()
    full = history.build(key, limit=10, session_messages_loader=loader, stats=stats)
    assert stats.compacted_delta_records == 3
    monkeypatch.setattr(transcript, "_MAX_TRANSCRIPT_PAGE_RECORDS", 8)
    events = _paged_events(history, key, messages)
    assert [event["text"] for event in events if event["event"] == "delta"] == ["one", "two", "three"]
    assert [event["text"] for event in events if event["event"] == "stream_end"] == ["onetwothree"]
    expected_ids = [prompt["id"] for prompt in index]
    assert [prompt["inputId"] for prompt in index] == ids
    for replay in (full["events"], events):
        users = [event for event in replay if event["event"] == "user_message"]
        assert [event["text"] for event in users] == ["A", "B", "C"]
        assert [event["projection_id"] for event in users] == expected_ids


def test_recover_incomplete_turns_indexes_session_signatures_once(monkeypatch):
    from nanobot.webui import transcript

    session_messages = [
        {"role": "user", "content": "unique-1"},
        {"role": "assistant", "content": "answer-1"},
        {"role": "user", "content": "unique-2"},
        {"role": "assistant", "content": "answer-2"},
        {"role": "user", "content": "ambiguous-empty-second"},
        {"role": "assistant", "content": "should-not-recover"},
        {"role": "user", "content": "ambiguous-empty-second"},
        {"role": "user", "content": "no-answer-yet"},
    ]
    session_turns = transcript._session_backfill_turns("websocket:rec", session_messages)
    assert len(session_turns) == 5

    signature_calls = 0
    original_sig = transcript._user_recovery_signature

    def counted_sig(event):
        nonlocal signature_calls
        signature_calls += 1
        return original_sig(event)

    monkeypatch.setattr(transcript, "_user_recovery_signature", counted_sig)

    # Incomplete turns without a single user event do not hash canonical session turns at all.
    no_single_user = [
        {"event": "delta", "text": "orphan"},
        {"event": "turn_end", "turn_id": "t0", "transcript_incomplete": True},
    ]
    assert transcript._recover_incomplete_turns(no_single_user, session_turns) == no_single_user
    assert signature_calls == 0

    lines = [
        {"event": "user", "text": "unique-1", "turn_id": "t1"},
        {"event": "delta", "text": "partial-1", "turn_id": "t1"},
        {"event": "turn_end", "turn_id": "t1", "transcript_incomplete": True},
        {"event": "user", "text": "ambiguous-empty-second", "turn_id": "t2"},
        {"event": "turn_end", "turn_id": "t2", "transcript_incomplete": True},
        {"event": "user", "text": "no-answer-yet", "turn_id": "t3"},
        {"event": "turn_end", "turn_id": "t3", "transcript_incomplete": True},
        {"event": "user", "text": "unique-2", "turn_id": "t4"},
        {"event": "delta", "text": "partial-2", "turn_id": "t4"},
        {"event": "turn_end", "turn_id": "t4", "transcript_incomplete": True},
    ]
    recovered = transcript._recover_incomplete_turns(lines, session_turns)
    # 5 canonical session turns indexed once + 4 single-user incomplete turns queried once each.
    assert signature_calls == len(session_turns) + 4
    answers = [
        (row.get("turn_id"), row.get("text"))
        for row in recovered
        if row.get("event") == "message" and not row.get("kind")
    ]
    assert answers == [("t1", "answer-1"), ("t4", "answer-2")]
    incomplete_ids = [
        row.get("turn_id")
        for row in recovered
        if row.get("event") == "turn_end" and row.get("transcript_incomplete") is True
    ]
    assert incomplete_ids == ["t2", "t3"]
