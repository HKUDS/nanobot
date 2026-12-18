from datetime import datetime

from nanobot.providers.base import ProviderConversationState
from nanobot.providers.model_options import ModelOptions
from nanobot.session.manager import Session, SessionManager
from nanobot.session.model_selection import SessionModelPreset
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY


def test_manager_roundtrips_full_history_and_private_state(tmp_path):
    manager = SessionManager(tmp_path)
    session = Session(key="cli:test", messages=[{"role": "user", "content": str(i)} for i in range(2001)])
    session.provider_state = ProviderConversationState(kind="openai_responses", provider="openai:test",
        model="test-model", version=1, payload={"response_id": "private"})
    manager.save(session)
    loaded = manager.read_session_snapshot(session.key)
    assert loaded is not session
    assert loaded.messages == session.messages
    assert loaded.provider_state == session.provider_state
    assert "provider_state" not in manager.read_session_file(session.key)
    assert manager.list_sessions()[0]["preview"] == "0"


def test_rename_model_preset_is_atomic(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path)
    choices = ModelOptions("low", False)
    assert SessionModelPreset.from_metadata({
        "_nanobot_model_preset": "old",
        "_nanobot_model_options": choices.to_dict(),
    }) == SessionModelPreset()
    manager.save(Session(key="cli:one", metadata=SessionModelPreset("old", choices).metadata_update()))
    manager.save(Session(key="cli:two", metadata=SessionModelPreset("old", choices).metadata_update()))
    original = manager._store.replace_metadata
    def fail_second(key, values, **kwargs):
        if key == "cli:two":
            raise OSError("disk full")
        return original(key, values, **kwargs)
    import pytest
    with monkeypatch.context() as patch:
        patch.setattr(manager._store, "replace_metadata", fail_second)
        with pytest.raises(OSError):
            manager.rename_model_preset("old", "new")
    assert all(SessionModelPreset.from_metadata(manager.get_or_create(key).metadata) == SessionModelPreset("old", choices)
               for key in ("cli:one", "cli:two"))
    assert manager.rename_model_preset("old", "new") == 2
    assert all(SessionModelPreset.from_metadata(manager.get_or_create(key).metadata) == SessionModelPreset("new", choices)
               for key in ("cli:one", "cli:two"))


def test_metadata_updates_do_not_replace_messages(tmp_path):
    manager = SessionManager(tmp_path)
    manager.save(Session(key="cli:test", messages=[{"role": "user", "content": "hello"}]))
    assert manager.update_session_metadata("cli:test", {"title": "new"})
    assert manager.read_session_file("cli:test")["messages"] == [{"role": "user", "content": "hello"}]
    assert manager.read_session_metadata("cli:test")["metadata"]["title"] == "new"
    assert not manager.update_session_metadata("cli:missing", {"title": "x"})
    assert manager._store.delete("cli:test")
    assert manager.read_session_file("cli:test") is None


async def test_child_headers_select_declared_children_and_preserve_descendant_deletion(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path)
    parent = "chat:项目'\"\\root"
    manager.save(Session(key=parent))
    manager.save(Session(key="chat:unrelated", metadata={"title": "unrelated"}))
    for key, kind, parent_key, second in (
        ("subagent:first", "subagent", parent, 1),
        ("extension:child", "extension", parent, 2),
        ("extension:grandchild", "extension", "extension:child", 3),
    ):
        manager.save(Session(
            key=key, updated_at=datetime(2026, 1, 1, 0, 0, second),
            messages=[{"role": "user", "content": "private transcript"}],
            metadata={
                PARENT_SESSION_KEY: parent_key, SESSION_TYPE_KEY: kind,
                "nested": {"value": key}, "runtime_checkpoint": {"step": 1},
                "pending_user_followups": [{"id": "queued"}],
            },
        ))

    def prohibit_full_listing():
        raise AssertionError("child queries must not materialize unrelated session headers")

    monkeypatch.setattr(manager._store, "list_metadata", prohibit_full_listing)
    assert manager._store.child_session_keys(parent) == ["extension:child", "subagent:first"]
    rows = manager.list_child_session_metadata(parent)
    assert [row["key"] for row in rows] == ["extension:child", "subagent:first"]
    assert rows[0]["updated_at"] == "2026-01-01T00:00:02"
    assert rows[0]["metadata"] == {
        PARENT_SESSION_KEY: parent, SESSION_TYPE_KEY: "extension",
        "nested": {"value": "extension:child"},
    }
    rows[0]["metadata"]["nested"]["value"] = "detached edit"
    assert manager.list_child_session_metadata(parent)[0]["metadata"]["nested"]["value"] == "extension:child"
    assert manager.read_session_metadata("extension:child")["metadata"]["runtime_checkpoint"] == {"step": 1}

    deleted = []
    manager.set_delete_observer(deleted.append)
    try:
        assert await manager.state.delete(parent)
    finally:
        await manager.state.aclose()
    assert set(deleted) == {parent, "subagent:first", "extension:child", "extension:grandchild"}
    assert [row["key"] for row in manager.list_sessions()] == ["chat:unrelated"]
    assert manager.list_child_session_metadata(parent) == []


def test_save_and_append_history_avoid_redundant_json_roundtrips(tmp_path, monkeypatch):
    import nanobot.session.sqlite_store as sqlite_store
    from nanobot.session.display_history import HistoryFact, HistoryKind

    manager = SessionManager(tmp_path)
    store = manager._store

    encode_calls: list[object] = []
    original_encode = sqlite_store._encode

    def counted_encode(value: object) -> str:
        encode_calls.append(value)
        return original_encode(value)

    messages = [
        {"role": "assistant", "content": f"step {i}", "timestamp": "2026-06-01T10:00:00"}
        for i in range(10)
    ] + [{"role": "user", "content": "first user prompt", "timestamp": "2026-06-01T10:01:00"}]
    session = Session(key="websocket:dedup-save", messages=messages)

    with monkeypatch.context() as mp:
        mp.setattr(sqlite_store, "_encode", counted_encode)
        store.save(session)
    # 11 messages encoded once each + 1 session metadata dict (never 22 message encodes).
    assert sum(isinstance(v, dict) and "role" in v for v in encode_calls) == len(messages)
    assert manager.list_sessions()[0]["preview"] == "first user prompt"

    # Incremental suffix save reuses encoded suffix records if preview scan reaches them.
    assistant_only = Session(
        key="websocket:suffix-save",
        messages=[{"role": "assistant", "content": "greeting", "timestamp": "2026-06-01T10:00:00"}],
    )
    store.save(assistant_only)
    assistant_only.messages.append(
        {"role": "user", "content": "appended question", "timestamp": "2026-06-01T10:02:00"}
    )
    encode_calls.clear()
    with monkeypatch.context() as mp:
        mp.setattr(sqlite_store, "_encode", counted_encode)
        store.save(assistant_only, message_start=1)
    assert sum(isinstance(v, dict) and "role" in v for v in encode_calls) == 2
    by_key = {row["key"]: row["preview"] for row in manager.list_sessions()}
    assert by_key["websocket:suffix-save"] == "appended question"

    # Standard str history facts never call json.loads during append_history and freeze caller dicts.
    caller_input = {"text": "frozen user question", "input_id": "in-1"}
    original_fact_encode = HistoryFact.encode

    def mutating_encode(fact: HistoryFact) -> str:
        encoded = original_fact_encode(fact)
        caller_input["text"] = "mutated after encode"
        return encoded

    def unexpected_loads(*_args, **_kwargs):
        raise AssertionError("append_history must not json.loads standard str fact records")

    with monkeypatch.context() as mp:
        mp.setattr(HistoryFact, "encode", mutating_encode)
        mp.setattr(sqlite_store.json, "loads", unexpected_loads)
        store.append_history(
            session.key,
            [
                HistoryFact(HistoryKind.INPUT, caller_input, "t1", "user", 1, 1000),
                HistoryFact(HistoryKind.TOOL_ACTIVITY, {"text": "rg"}, "t1", "activity", 2, 1001),
                HistoryFact(HistoryKind.ANSWER_SEGMENT, {"text": "frozen answer"}, "t1", "answer", 3, 1002),
                HistoryFact(HistoryKind.COMPLETION, {}, "t1", "complete", 4, 1003),
            ],
            expected_generation=session.generation,
        )

    with store.transaction(write=False) as db:
        head = db.execute(
            "SELECT preview, user_preview, updated_at_ms, revision FROM history_heads WHERE session_key=?",
            (session.key,),
        ).fetchone()
    assert tuple(head) == ("frozen answer", "frozen user question", 1003, 1)
    stored_facts = store.project_history(session.key, lambda reader: reader.all_facts())
    assert stored_facts[0].content["text"] == "frozen user question"

    # Non-str content blocks still round-trip through serialized JSON semantics.
    block_session = Session(key="websocket:block-preview")
    store.save(block_session)
    store.append_history(
        block_session.key,
        [HistoryFact(HistoryKind.ANSWER, {"text": ({"type": "text", "text": "tuple block"},)}, "t2", "answer", 1, 2000)],
        expected_generation=block_session.generation,
    )
    with store.transaction(write=False) as db:
        block_preview = db.execute(
            "SELECT preview FROM history_heads WHERE session_key=?",
            (block_session.key,),
        ).fetchone()[0]
    assert block_preview == "tuple block"
