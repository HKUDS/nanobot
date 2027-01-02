import asyncio
import sqlite3
import threading

import pytest
from agent.session_helpers import peek_session

from nanobot.bus.events import InboundMessage
from nanobot.providers.base import ProviderConversationState
from nanobot.session.manager import SessionManager, SessionPolicy
from nanobot.session.sqlite_store import SessionConflictError


@pytest.mark.parametrize("archived", [False, True], ids=["full", "archived"])
async def test_append_does_not_resubmit_committed_rows(tmp_path, archived):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.import_messages("chat:a", [
        {"role": "user", "content": str(i)} for i in range(100)
    ])
    if archived:
        await state.commit_summary(draft, "summary", archive_end=100)
        draft = await state.get_replay(draft.key)
    before = manager.read_session_snapshot(draft.key).messages
    with sqlite3.connect(manager._store.path) as db:
        for event, row in [("INSERT", "NEW"), ("UPDATE", "OLD"), ("DELETE", "OLD")]:
            db.execute(f"""CREATE TRIGGER reject_{event} BEFORE {event} ON messages
                           WHEN {row}.position < {len(before)} BEGIN SELECT RAISE(ABORT, 'prefix'); END""")
    draft.add_message("user", "new input")
    await state.prepare_input(draft)
    draft.add_message("assistant", "new answer")
    await state.finish_turn(draft)
    stored = manager.read_session_snapshot(draft.key)
    assert stored.messages[:-2] == before
    assert [m["content"] for m in stored.messages[-2:]] == ["new input", "new answer"]
    await state.aclose()


async def test_metadata_checkpoint_and_followups_do_not_read_history(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.import_messages("websocket:a", [
        {"role": "user", "content": str(i)} for i in range(100)
    ])

    def deny_history(action, table, *_args):
        return sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_READ and table == "messages" else sqlite3.SQLITE_OK

    def protect():
        with manager._store.transaction() as db:
            db.set_authorizer(deny_history)

    await state._execute(draft.key, protect)
    await state.update_metadata(draft.key, {"title": "new"})
    assert await state.open_with_metadata(
        draft.key, {"webui": True}, expected_generation=draft.generation,
    ) == (draft.generation, False)
    draft.provider_state = ProviderConversationState("openai_responses", "test", "test", 1)
    await state.checkpoint_view(draft, {"step": 1})
    before_followup = manager.read_session_snapshot(draft.key).updated_at
    assert before_followup == draft.updated_at
    identifier = await state.queue_followup(draft.key, InboundMessage(
        channel="websocket", sender_id="u", chat_id="a", content="follow-up",
    ))
    assert identifier
    assert manager.read_session_snapshot(draft.key).updated_at > before_followup
    await state.acknowledge_followups(draft.key, [identifier])
    await state.aclose()
    stored = manager.read_session_snapshot(draft.key)
    assert len(stored.messages) == 100
    assert stored.metadata["title"] == "new"
    assert stored.metadata["webui"] is True
    assert stored.provider_state == draft.provider_state
    assert stored.metadata["runtime_checkpoint"] == {"step": 1}
    assert not stored.metadata.get("pending_user_followups")


@pytest.mark.parametrize("transient", [False, True])
async def test_nested_draft_edits_and_failed_commits_remain_private(tmp_path, transient):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = (
        await state.register_transient("chat:a")
        if transient
        else await state.get("chat:a")
    )
    draft.messages.append({"role": "user", "content": [{"type": "text", "text": "original"}]})
    await state.prepare_input(draft)
    peer = await state.get(draft.key)
    draft.messages[0]["content"][0]["text"] = "edited"
    assert peek_session(state, draft.key).messages[0]["content"][0]["text"] == "original"
    await state.finish_turn(draft)
    assert peer.messages[0]["content"][0]["text"] == "original"
    peer.add_message("assistant", "stale append")
    with pytest.raises(SessionConflictError):
        await state.finish_turn(peer)
    draft.messages[0]["content"][0]["text"] = "unsaved after commit"
    assert (await state.get(draft.key)).messages[0]["content"][0]["text"] == "edited"
    await state.aclose()


async def test_checkpoint_uses_committed_summary_after_external_edit(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.import_messages("chat:a", [{"role": "user", "content": "start"}])
    try:
        first = {
            "summary_checkpoint": {"text": "original", "preceding_offset": 0},
            "preceding_messages": [
                {"role": "assistant", "tool_calls": [{"id": "read", "function": {"name": "read_file"}}]},
                {"role": "tool", "tool_call_id": "read", "content": "hello"},
            ],
        }
        await state.checkpoint_view(draft, first)
        first["summary_checkpoint"]["text"] = "caller change"
        first["preceding_messages"][0]["tool_calls"].clear()
        local = draft.metadata["runtime_checkpoint"]
        local["summary_checkpoint"]["text"] = "draft change"
        local["preceding_messages"][0]["tool_calls"][0]["function"]["name"] = "changed"
        committed = peek_session(state, draft.key).metadata["runtime_checkpoint"]
        assert committed == manager.read_session_snapshot(draft.key).metadata["runtime_checkpoint"]
        assert committed["summary_checkpoint"]["text"] == "original"
        assert committed["preceding_messages"][0]["tool_calls"][0]["function"]["name"] == "read_file"
        other = SessionManager(tmp_path)
        session = other.get_or_create(draft.key)
        session.metadata["runtime_checkpoint"]["summary_checkpoint"]["text"] = "revised"
        other.save(session)
        await state.checkpoint_view(draft, {"phase": "tools_completed"})
        stored = manager.read_session_snapshot(draft.key)
        assert stored.metadata["runtime_checkpoint"]["summary_checkpoint"]["text"] == "revised"
    finally:
        await state.aclose()


@pytest.mark.parametrize("persist", [False, True])
async def test_fork_retains_policy_on_read_and_respects_history_storage(tmp_path, persist):
    manager = SessionManager(tmp_path)
    state = manager.state
    policy = SessionPolicy(persist=persist, log_content=False, disabled_tools=frozenset({"exec"}))
    try:
        source = await state.create_child("chat:parent", "chat:source", metadata={}, policy=policy)
        source.add_message("user", "first")
        source.add_message("assistant", "reply")
        await state.finish_turn(source)

        def project(session):
            assert session.policy.persist
            return []

        fork = await state.fork(source.key, "chat:fork", 1, history_projection=project)
        assert fork is not None and fork.policy == policy
        assert (manager.read_session_snapshot(fork.key) is not None) == persist
        reread = await state.read(fork.key)
        assert reread is not None and reread.policy == policy
        assert reread.messages == fork.messages
        with pytest.raises(SessionConflictError):
            await state.fork(source.key, fork.key, 0)
        assert (await state.read(fork.key)).messages == fork.messages
    finally:
        await state.aclose()


async def test_persistent_fork_rejects_existing_transient_target(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    try:
        source = await state.import_messages("chat:source", [{"role": "user", "content": "first"}])
        target = await state.register_transient("chat:target")

        with pytest.raises(SessionConflictError):
            await state.fork(source.key, target.key, 1)

        assert manager.read_session_snapshot(target.key) is None
        reread = await state.read(target.key)
        assert reread is not None and reread.policy == target.policy
        assert reread.messages == []
    finally:
        await state.aclose()


async def test_import_and_fork_returns_do_not_alias_committed_records(tmp_path):
    state = SessionManager(tmp_path).state
    source = await state.import_messages("chat:a", [
        {"role": "user", "content": [{"type": "text", "text": "original"}]},
        {"role": "user", "content": "next"},
    ])
    fork = await state.fork(source.key, "chat:b", 1)
    source.messages[0]["content"][0]["text"] = "import edit"
    fork.messages[0]["content"][0]["text"] = "fork edit"
    for key in (source.key, fork.key):
        assert (await state.get(key)).messages[0]["content"][0]["text"] == "original"
    await state.aclose()


async def test_external_append_merges_and_external_edit_conflicts(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.import_messages("chat:a", [{"role": "user", "content": "first"}])
    other = SessionManager(tmp_path)
    external = other.get_or_create(draft.key)
    external.add_message("assistant", "external")
    context = ProviderConversationState("openai_responses", "test", "test", 1)
    external.provider_state = context
    external.metadata["_last_usage"] = {"input_tokens": 10}
    other.save(external)
    draft.metadata["_last_usage"] = {"input_tokens": 20}
    draft.add_message("assistant", "local")
    await state.finish_turn(draft)
    assert [m["content"] for m in draft.messages] == ["first", "external", "local"]
    assert draft.provider_state is None and "_last_usage" not in draft.metadata
    external = other.get_or_create(draft.key)
    external.messages[0]["content"] = "replaced"
    other.save(external)
    await state.update_metadata(draft.key, {"title": "new"})
    draft.provider_state = context
    await state.checkpoint_view(draft, {"phase": "tools_completed"})
    assert manager.read_session_snapshot(draft.key).provider_state is None
    draft.add_message("assistant", "stale")
    with pytest.raises(SessionConflictError):
        await state.finish_turn(draft)
    assert (await state.get(draft.key)).messages[0]["content"] == "replaced"
    await state.aclose()


async def test_rejected_write_does_not_change_cached_snapshot(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.import_messages("chat:a", [{"role": "user", "content": "first"}])
    with sqlite3.connect(manager._store.path) as db:
        db.execute("""CREATE TRIGGER reject_append BEFORE INSERT ON messages
                      WHEN NEW.position > 0 BEGIN SELECT RAISE(ABORT, 'injected'); END""")
    draft.add_message("assistant", "rejected")
    draft.metadata["title"] = "rejected"
    with pytest.raises(sqlite3.IntegrityError, match="injected"):
        await state.finish_turn(draft)
    cached = peek_session(state, draft.key)
    assert len(cached.messages) == 1
    assert "title" not in cached.metadata
    assert manager.read_session_snapshot(draft.key).messages == cached.messages
    await state.aclose()


async def test_truncation_and_summary_keep_storage_and_cache_in_sync(tmp_path):
    manager = SessionManager(tmp_path)
    state = manager.state
    draft = await state.import_messages("chat:a", [
        {"role": "user", "content": str(i)} for i in range(5)
    ])
    draft.messages = draft.messages[:3]
    await state.finish_turn(draft)
    await state.commit_summary(draft, "summary", archive_end=2)
    current = await state.get(draft.key)
    await state.update_metadata(draft.key, {"title": "after summary"})
    stored = manager.read_session_snapshot(draft.key)
    assert len(stored.messages) == 4
    assert stored.last_archived == current.last_archived == 2
    assert stored.messages == current.messages == peek_session(state, draft.key).messages
    await state.aclose()


@pytest.mark.parametrize("transient", [False, True])
async def test_metadata_callback_result_is_detached(tmp_path, transient):
    state = SessionManager(tmp_path).state
    if transient:
        await state.register_transient("chat:a")
    else:
        await state.get("chat:a")
    shared = {"nested": ["saved"]}

    def change(metadata):
        metadata["custom"] = shared
        return shared

    result, metadata = await state.mutate_metadata("chat:a", change)
    result["nested"].append("result mutation")
    metadata["custom"]["nested"].append("metadata mutation")
    shared["nested"].append("callback mutation")
    assert peek_session(state, "chat:a").metadata["custom"] == {"nested": ["saved"]}
    assert (await state.get("chat:a")).metadata["custom"] == {"nested": ["saved"]}
    await state.aclose()


async def test_owner_reuses_worker_connections_and_closes_them_after_drain(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path)
    connections = []
    closed = []
    original_connect = sqlite3.connect

    class TrackedConnection(sqlite3.Connection):
        def execute(self, *args, **kwargs):
            assert threading.get_ident() == self.owner_thread
            return super().execute(*args, **kwargs)

        def close(self):
            closed.append((id(self), threading.get_ident()))
            return super().close()

    def connect(*args, **kwargs):
        connection = original_connect(*args, **kwargs, factory=TrackedConnection)
        connection.owner_thread = threading.get_ident()
        connections.append((id(connection), threading.get_ident()))
        return connection

    monkeypatch.setattr(sqlite3, "connect", connect)
    state = manager.state
    await state.get("chat:a")
    await state.update_metadata("chat:a", {"title": "new"})
    await state.get("chat:a")
    assert len(connections) == 2
    assert all(thread_id != threading.get_ident() for _, thread_id in connections)
    assert closed == []
    await asyncio.gather(state.aclose(), state.aclose())
    assert {identifier for identifier, _ in closed} == {identifier for identifier, _ in connections}
    assert len(closed) == len(connections)
    assert all(thread_id != threading.get_ident() for _, thread_id in closed)


async def test_cold_turn_and_second_compaction_keep_compressed_prefix_untouched(tmp_path, monkeypatch):
    from datetime import datetime, timedelta

    from nanobot.session import sqlite_archive

    manager = SessionManager(tmp_path)
    key = "websocket:archived"
    seeded = manager.get_or_create(key)
    for i in range(40):
        seeded.add_message("user" if i % 2 == 0 else "assistant", f"old {i} " + ("z" * 300))
    seeded.commit_summary_checkpoint("Summary 1")
    seeded.add_message("user", "recent q")
    seeded.add_message("assistant", "recent a")
    manager.save(seeded)
    original_preview = manager.list_sessions()[0]["preview"]

    cutoff = (datetime.now() + timedelta(minutes=1)).isoformat()
    manager._store.set_archived([key], True)
    assert manager._store.compress_archived(key, cutoff)
    manager._store.set_archived([key], False)

    inflated = []
    original_inflate = sqlite_archive.inflate

    def track_inflate(blob):
        text = original_inflate(blob)
        inflated.append(text)
        return text

    reopened = SessionManager(tmp_path)
    state = reopened.state
    try:
        with monkeypatch.context() as mp:
            mp.setattr(sqlite_archive, "inflate", track_inflate)
            draft = await state.read_replay(key)
            assert draft is not None
            assert draft.message_offset == 40
            assert draft.total_message_count == 43
            assert len(draft.messages) == 3
            assert peek_session(state, key) is None
            assert state.peek_header(key) is not None
            assert state.peek_header(key).last_archived == 40

            await state.update_metadata(key, {"title": "retained"})
            draft.add_message("user", "next q")
            await state.prepare_input(draft)
            await state.checkpoint_view(draft, {"phase": "model_input"})
            await state.record_delivery(key, "proactive note", {}, expected_generation=draft.generation)

            draft2 = await state.read_replay(key)
            assert draft2 is not None
            reopened.state.forget_transient(key)
            draft2.add_message("assistant", "next a")
            await state.finish_turn(draft2)

            await state.commit_summary(draft2, "Summary 2", archive_end=draft2.total_message_count)
            with pytest.raises(SessionConflictError):
                await state.commit_summary(draft2, "obsolete summary", archive_end=draft2.total_message_count)

        assert not any("old " in text for text in inflated)

        stored = reopened.read_session_snapshot(key)
        assert stored is not None
        assert stored.last_archived == 46
        assert len(stored.messages) == 47
        assert reopened.list_sessions()[0]["preview"] == original_preview
        assert [m["content"] for m in stored.messages[41:46]] == [
            "recent q", "recent a", "next q", "proactive note", "next a",
        ]
        fork = await state.fork(key, "websocket:fork", 1)
        assert fork is not None and fork.messages == seeded.messages[:2]
        assert (await state.read(key)).messages == stored.messages
        assert peek_session(state, key).messages == stored.messages
    finally:
        await state.aclose()


@pytest.mark.parametrize("external", [False, True], ids=["same_owner", "other_owner"])
async def test_archived_edit_rejects_open_replay_turn(tmp_path, external):
    writer = SessionManager(tmp_path)
    seed = writer.get_or_create("chat:conflict")
    seed.add_message("user", "old")
    seed.commit_summary_checkpoint("summary")
    seed.add_message("user", "tail")
    writer.save(seed)
    state = SessionManager(tmp_path).state
    try:
        turn = await state.get_replay(seed.key)
        edit = writer.get_or_create(seed.key) if external else await state.get(seed.key)
        edit.messages[0]["content"] = "edited prefix"
        if external:
            writer.save(edit)
        else:
            await state.finish_turn(edit)
        await state.update_metadata(seed.key, {"title": "after edit"})
        turn.add_message("assistant", "stale reply")
        with pytest.raises(SessionConflictError):
            await state.finish_turn(turn)
        assert (await state.get(seed.key)).messages == edit.messages
    finally:
        await state.aclose()


async def test_invalid_archive_boundary_keeps_history_on_cold_and_cached_reads(tmp_path):
    corrupt_mgr = SessionManager(tmp_path)
    corrupt = corrupt_mgr.get_or_create("chat:corrupt")
    corrupt.add_message("user", "keep me")
    corrupt_mgr.save(corrupt)
    with sqlite3.connect(corrupt_mgr._store.path) as db:
        db.execute("UPDATE sessions SET last_archived = 999 WHERE key = ?", ("chat:corrupt",))
    reloaded = await corrupt_mgr.state.read_replay("chat:corrupt")
    assert reloaded is not None
    assert reloaded.message_offset == 0
    assert reloaded.last_archived == 0
    assert [m["content"] for m in reloaded.messages] == ["keep me"]
    warm = await corrupt_mgr.state.get_replay(corrupt.key)
    assert warm.message_offset == 0
    assert warm.messages == reloaded.messages
    await corrupt_mgr.state.aclose()


async def test_open_replay_turn_merges_deliveries_without_a_revision_limit(tmp_path):
    manager = SessionManager(tmp_path)
    seed = manager.get_or_create("chat:archived")
    seed.add_message("user", "archived")
    seed.commit_summary_checkpoint("summary")
    manager.save(seed)
    state = manager.state
    try:
        turn = await state.get_replay(seed.key)
        for index in range(65):
            await state.record_delivery(seed.key, str(index), {}, expected_generation=seed.generation)
        continuation = ProviderConversationState(
            kind="openai_responses", provider="openai:test", model="test", version=1, payload={},
        )
        turn.provider_state = continuation
        await state.checkpoint_view(turn, {"phase": "tools_completed"})
        assert manager.read_session_snapshot(seed.key).provider_state is None
        turn.add_message("assistant", "turn reply")
        await state.finish_turn(turn)
        assert turn.provider_state is None
        assert [m["content"] for m in turn.messages[1:]] == [*map(str, range(65)), "turn reply"]

        fresh = await state.get_replay(seed.key)
        fresh.provider_state = continuation
        fresh.metadata["_last_usage"] = {"input_tokens": 300}
        await state.finish_turn(fresh)
        stored = manager.read_session_snapshot(seed.key)
        assert stored.provider_state == continuation
        assert stored.metadata["_last_usage"] == {"input_tokens": 300}
    finally:
        await state.aclose()
