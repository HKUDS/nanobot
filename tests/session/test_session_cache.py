import pytest
from agent.session_helpers import peek_session

from nanobot.session.manager import Session, SessionManager
from nanobot.session.sqlite_store import SessionConflictError


async def test_committed_view_cache_evicts_least_recently_used(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.session.state.snapshot_capacity", lambda: 2)
    manager = SessionManager(tmp_path)
    cold = Session(key="cold")
    cold.add_message("user", "still on disk")
    manager.save(cold)
    state = manager.state
    try:
        await state.get("hot")
        await state.get("cold")
        assert state.peek_header("hot") is not None
        await state.get("new")
        assert peek_session(state, "cold") is None
        await state.update_metadata("hot", {"title": "updated"})
        assert (await state.get("cold")).messages == cold.messages
        assert peek_session(state, "new") is None
        assert state.peek_metadata("hot") == {"title": "updated"}
    finally:
        await state.aclose()


async def test_cached_views_are_detached(tmp_path):
    state = SessionManager(tmp_path).state
    await state.get("chat:a")
    await state.update_metadata("chat:a", {"title": "saved"})
    cached = peek_session(state, "chat:a")
    cached.metadata["title"] = "unsaved"
    assert peek_session(state, "chat:a").metadata["title"] == "saved"
    await state.aclose()


async def test_transient_session_never_reaches_storage(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.register_transient(
        "temporary:a", disabled_tools=frozenset({"create_goal"})
    )
    draft.add_message("user", "private")
    await state.prepare_input(draft)
    draft.add_message("assistant", "answer")
    await state.finish_turn(draft)
    assert len((await state.get(draft.key)).messages) == 2
    assert manager.read_session_snapshot(draft.key) is None
    assert manager.list_sessions() == []
    state.forget_transient(draft.key)
    with pytest.raises(SessionConflictError):
        await state.finish_turn(draft)
    await state.aclose()
