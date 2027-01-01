import asyncio
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path

import pytest

import nanobot.session.sqlite_store as sqlite_store
from nanobot.providers.base import ProviderConversationState
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import Session, SessionManager
from nanobot.session.sqlite_store import SessionConflictError, SqliteSessionStore
from nanobot.webui.transcript import build_webui_thread_response


def test_sync_store_conflicts_rollback_and_version_tokens(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "stale_save")
    session = Session(key="chat:a")
    manager.save(session)
    old = manager.get_or_create(session.key)
    session.add_message("user", "new")
    manager.save(session)
    old.add_message("user", "stale")
    with pytest.raises(SessionConflictError):
        manager.save(old)
    assert manager.get_or_create(session.key).messages[-1]["content"] == "new"

    manager = SessionManager(tmp_path / "tx_rollback")

    def write_then_fail() -> None:
        s = Session(
            key="chat:a",
            metadata={"runtime_checkpoint": {"step": 1}, "pending_user_followups": [{"id": "x"}]},
        )
        s.add_message("user", "hello")
        manager.save(s)
        raise RuntimeError("injected failure")

    with pytest.raises(RuntimeError):
        manager._store.run_write(write_then_fail)
    assert manager.list_sessions() == []
    with sqlite3.connect(manager.sessions_dir / "sessions.sqlite3") as db:
        for table in ("sessions", "messages", "checkpoints", "pending_inputs"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0

    manager = SessionManager(tmp_path / "version_token")
    key = "websocket:version"
    assert manager.read_session_version(key) is None
    session = manager.get_or_create(key)
    session.messages = [{"role": "user", "content": "first"}]
    manager.save(session)
    first = manager.read_session_version(key)
    assert first == (session.generation, session.revision)
    session.messages[0]["content"] = "edited"
    manager.save(session)
    second = manager.read_session_version(key)
    assert second == (first[0], first[1] + 1)
    assert manager.read_session_metadata(key)["updated_at"] == session.updated_at.isoformat()
    manager._store.delete(key)
    assert manager.read_session_version(key) is None
    replacement = manager.get_or_create(key)
    manager.save(replacement)
    assert manager.read_session_version(key) == (replacement.generation, first[1])
    assert replacement.generation != first[0]

    def unexpected_decode(*args, **kwargs):
        pytest.fail("version read decoded history or metadata")

    with monkeypatch.context() as patch:
        patch.setattr("nanobot.session.sqlite_store._object", unexpected_decode)
        assert manager.read_session_version(key) == (replacement.generation, replacement.revision)


def test_committed_checkpoint_survives_process_exit(tmp_path):
    workspace, root = tmp_path / "workspace", tmp_path / "storage"
    script = '''
import asyncio, os, sys
from pathlib import Path
from nanobot.session.manager import SessionManager
async def main():
    state = SessionManager(Path(sys.argv[1]), sessions_root=Path(sys.argv[2])).state
    draft = await state.get("chat:a")
    draft.add_message("user", "accepted")
    draft.metadata["pending_user_turn"] = True
    await state.prepare_input(draft)
    await state.checkpoint_view(draft, {"step": "tool-finished"})
    os._exit(0)
asyncio.run(main())
'''
    subprocess.run([sys.executable, "-c", script, str(workspace), str(root)], check=True, timeout=15)
    manager = SessionManager(workspace, sessions_root=root)
    session = manager.get_or_create("chat:a")
    assert session.messages[0]["content"] == "accepted"
    assert session.metadata["runtime_checkpoint"] == {"step": "tool-finished"}


async def test_turn_lifecycle_metadata_detached_reads_and_checkpoint_isolation(tmp_path):
    state = SessionManager(tmp_path / "lifecycle").state
    try:
        draft = await state.get("chat:metadata-turn")
        draft.add_message("user", "hello")
        draft.metadata["pending_user_turn"] = True
        await state.prepare_input(draft)
        await state.update_metadata(draft.key, {"title": "new title"})
        draft.add_message("assistant", "answer")
        await state.finish_turn(draft)
        loaded = await state.get(draft.key)
        assert loaded.metadata["title"] == "new title"
        assert [row["content"] for row in loaded.messages] == ["hello", "answer"]
        assert "pending_user_turn" not in loaded.metadata

        reset_draft = await state.get("chat:reset-late")
        reset_draft.add_message("user", "hello")
        await state.prepare_input(reset_draft)
        await state.reset(reset_draft.key)
        reset_draft.add_message("assistant", "late")
        with pytest.raises(SessionConflictError):
            await state.finish_turn(reset_draft)
        with pytest.raises(SessionConflictError):
            await state.checkpoint_view(reset_draft, {"step": 2})
        assert (await state.get(reset_draft.key)).messages == []

        await state.import_messages("chat:detached", [{"role": "user", "content": "hello"}])
        detached_draft = await state.get("chat:detached")
        detached_draft.messages[0]["content"] = "edited"
        detached_draft.metadata["title"] = "unsaved"
        detached_loaded = await state.get("chat:detached")
        assert detached_loaded.messages[0]["content"] == "hello"
        assert "title" not in detached_loaded.metadata
    finally:
        await state.aclose()

    manager = SessionManager(tmp_path / "checkpoint_no_rewrite")
    state = manager.state
    try:
        draft = await state.import_messages("chat:a", [
            {"role": "user", "content": "earlier question"},
            {"role": "assistant", "content": "earlier answer"},
        ])
        draft.add_message("user", "hello")
        await state.prepare_input(draft)
        accepted = manager.read_session_snapshot(draft.key).messages
        assert accepted == draft.messages
        path = manager.sessions_dir / "sessions.sqlite3"
        with sqlite3.connect(path) as db:
            for operation in ("INSERT", "UPDATE", "DELETE"):
                db.execute(f"""CREATE TRIGGER prohibit_{operation.lower()} BEFORE {operation} ON messages
                               BEGIN SELECT RAISE(ABORT, 'rewritten'); END""")
        await state.checkpoint_view(draft, {"step": 1})
    finally:
        await state.aclose()
    stored = manager.read_session_snapshot(draft.key)
    assert stored.messages == accepted
    assert stored.metadata["runtime_checkpoint"] == {"step": 1}


async def test_concurrency_locks_owner_isolation_and_worker_offload(tmp_path, monkeypatch):
    import nanobot.session.state as owner
    from nanobot.session.state import SessionState

    manager = SessionManager(tmp_path / "lock_nonblocking")
    state = manager.state
    await state.get("chat:a")
    await state.update_metadata("chat:a", {"title": "old"})
    ready, release = threading.Event(), threading.Event()

    def hold_lock():
        with sqlite3.connect(manager.sessions_dir / "sessions.sqlite3") as db:
            db.execute("BEGIN IMMEDIATE")
            ready.set()
            release.wait(5)

    thread = threading.Thread(target=hold_lock)
    thread.start()
    await asyncio.to_thread(ready.wait, 2)
    task = asyncio.create_task(state.update_metadata("chat:a", {"title": "new"}))
    try:
        start = time.monotonic()
        await asyncio.sleep(0.03)
        assert time.monotonic() - start < 0.3
        assert not task.done()
    finally:
        release.set()
        await task
        thread.join()
        await state.aclose()

    manager = SessionManager(tmp_path / "read_no_wait")
    state = manager.state
    await state.get("chat:write")
    await state.get("chat:read")
    await state.update_metadata("chat:read", {"title": "committed"})
    ready, release = threading.Event(), threading.Event()

    def hold_for_read():
        with sqlite3.connect(manager._store.path) as db:
            db.execute("BEGIN IMMEDIATE")
            ready.set()
            assert release.wait(5)

    thread = threading.Thread(target=hold_for_read)
    thread.start()
    await asyncio.to_thread(ready.wait, 2)
    write = asyncio.create_task(state.update_metadata("chat:write", {"title": "waiting"}))
    try:
        await asyncio.sleep(0)
        metadata = await asyncio.wait_for(state.read_metadata("chat:read"), timeout=2)
        draft = await asyncio.wait_for(state.get("chat:read"), timeout=2)
        header = await asyncio.wait_for(state.get_header("chat:read"), timeout=2)
        assert metadata["metadata"]["title"] == draft.metadata["title"] == header.metadata["title"] == "committed"
        assert not write.done()
    finally:
        release.set()
        await write
        thread.join()
        await state.aclose()

    manager = SessionManager(tmp_path / "multi_owner")
    first = SessionState(manager._store)
    second = SessionState(manager._store)
    try:
        await first.get("chat:first")
        await second.get("chat:second")
        await first.aclose()
        await second.update_metadata("chat:second", {"title": "still open"})
        assert (await second.get("chat:second")).metadata["title"] == "still open"
    finally:
        await first.aclose()
        await second.aclose()

    manager = SessionManager(tmp_path / "sync_rejected")
    state = manager.state
    try:
        await state.get("chat:a")
        with pytest.raises(RuntimeError, match="async owner"):
            manager.save(Session(key="chat:a"))
        with pytest.raises(RuntimeError, match="async owner"):
            manager.update_session_metadata("chat:a", {"title": "bypass"})
    finally:
        await state.aclose()

    state = SessionManager(tmp_path / "worker_copy").state
    try:
        draft = await state.get("chat:copy")
        draft.add_message("user", "large transcript" * 10000)
        loop_thread = threading.get_ident()
        original_copy = owner.deepcopy
        copied = threading.Event()

        def checked_copy(value):
            if isinstance(value, Session) or (isinstance(value, dict) and "role" in value):
                assert threading.get_ident() != loop_thread
                copied.set()
            return original_copy(value)

        with monkeypatch.context() as patch:
            patch.setattr(owner, "deepcopy", checked_copy)
            await state.prepare_input(draft)
            await state.checkpoint_view(draft, {"step": 1})
            await state.finish_turn(draft)
        assert copied.is_set()
        assert (await state.read(draft.key)).messages == draft.messages
    finally:
        await state.aclose()


async def test_cancellation_settles_accepted_write_and_read_delete_serialization(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "cancel_settle")
    state = manager.state
    ready, release = threading.Event(), threading.Event()
    original = manager._store.save

    def blocked(session, **kwargs):
        ready.set()
        release.wait(5)
        return original(session, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(manager._store, "save", blocked)
        task = asyncio.create_task(state.import_messages("chat:a", [{"role": "user", "content": "accepted"}]))
        await asyncio.to_thread(ready.wait, 2)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert (await state.get("chat:a")).messages[0]["content"] == "accepted"
    await state.aclose()
    with pytest.raises(RuntimeError, match="closed"):
        await state.get("chat:a")

    manager = SessionManager(tmp_path / "read_delete_serial")
    state = manager.state
    try:
        await state.get("chat:a")
        loaded, release = threading.Event(), threading.Event()
        original_load = state._load
        first = True

        def paused_load(key, *, history=True):
            nonlocal first
            session = original_load(key, history=history)
            if first and key == "chat:a":
                first = False
                loaded.set()
                release.wait(5)
            return session

        with monkeypatch.context() as patch:
            patch.setattr(state, "_load", paused_load)
            read = asyncio.create_task(state.read("chat:a"))
            assert await asyncio.to_thread(loaded.wait, 2)
            deletion = asyncio.create_task(state.delete("chat:a"))
            await asyncio.sleep(0.05)
            assert not deletion.done()
            release.set()
            assert await read is not None
            assert await deletion
        assert state.peek_header("chat:a") is None
        assert manager.read_session_snapshot("chat:a") is None
    finally:
        await state.aclose()


async def test_generation_guards_deletion_and_transient_discard(tmp_path):
    manager = SessionManager(tmp_path / "generation_guards")
    state = manager.state
    try:
        draft = await state.get("chat:deleted")
        await state.delete(draft.key)
        with pytest.raises(SessionConflictError):
            await state.mutate_metadata(
                draft.key, lambda metadata: metadata.update(title="late title"),
                expected_generation=draft.generation,
            )
        with pytest.raises(SessionConflictError):
            await state.commit_summary(draft, "late summary", archive_end=0)
        assert await state.read(draft.key) is None

        with pytest.raises(SessionConflictError, match="does not exist"):
            await state.update_metadata("chat:missing", {"title": "late"})
        with pytest.raises(SessionConflictError, match="does not exist"):
            await state.record_delivery(
                "chat:missing", "late", {}, expected_generation="deleted-generation",
            )
        assert manager.read_session_snapshot("chat:missing") is None

        session = await state.get("chat:delete-late")
        assert await state.delete(session.key, expected_generation=session.generation)
        with pytest.raises(SessionConflictError):
            await state.record_delivery(
                session.key, "deleted-secret", {}, expected_generation=session.generation,
            )
        with pytest.raises(SessionConflictError):
            await state.update_metadata(
                session.key, {"secret": "deleted-secret"}, expected_generation=session.generation,
            )
        assert manager.read_session_snapshot(session.key) is None

        old = await state.get("chat:recreated")
        assert await state.delete(old.key, expected_generation=old.generation)
        current = await state.get(old.key)
        assert current.generation != old.generation
        with pytest.raises(SessionConflictError, match="replaced session"):
            await state.record_delivery(
                old.key, "old result", {}, expected_generation=old.generation,
            )
        loaded = await state.read(old.key)
        assert loaded is not None and loaded.messages == []

        transient = await state.register_transient("temporary:a")
        await state.discard(transient.key)
        with pytest.raises(SessionConflictError):
            await state.record_delivery(
                transient.key, "private late result", {}, expected_generation=transient.generation,
            )
        assert manager.read_session_snapshot(transient.key) is None

        nonempty = await state.get("chat:nonempty")
        with pytest.raises(ValueError, match="requires a session generation"):
            await state.record_delivery(nonempty.key, "unguarded", {}, expected_generation="")
        await state.record_delivery(
            nonempty.key, "current", {}, expected_generation=nonempty.generation,
        )
        assert [message["content"] for message in (await state.get(nonempty.key)).messages] == [
            "current",
        ]
    finally:
        await state.aclose()


async def test_archive_lifecycle_and_atomic_batch_rollback(tmp_path):
    reopen_dir = tmp_path / "archive_reopen"
    manager = SessionManager(reopen_dir)
    state = manager.state
    try:
        await state.import_messages("websocket:active", [{"role": "user", "content": "keep history"}])
        fork = await state.fork("websocket:active", "websocket:empty", 0)
        assert fork is not None and fork.messages == []
        manager.get_or_create("websocket:draft")
        original = manager.read_session_snapshot("websocket:active")
        assert await state.import_archives(["websocket:active"]) == ["websocket:active"]
        await state.set_archived(["websocket:empty", "websocket:draft", "websocket:missing"], True)
        assert await state.archived_keys() == ["websocket:active", "websocket:empty"]
        assert manager.read_session_snapshot("websocket:draft") is None
        assert manager.read_session_snapshot("websocket:missing") is None
        assert manager.read_session_snapshot("websocket:empty") == fork
        assert manager.read_session_version(fork.key) == (fork.generation, fork.revision)
        assert manager.read_session_snapshot("websocket:active") == original
    finally:
        await state.aclose()

    reopened = SessionManager(reopen_dir).state
    try:
        assert await reopened.archived_keys() == ["websocket:active", "websocket:empty"]
        await reopened.reset("websocket:active")
        assert await reopened.archived_keys() == ["websocket:active", "websocket:empty"]
        assert (await reopened.read("websocket:active")).messages == []
        await reopened.set_archived(["websocket:active"], False)
        assert await reopened.import_archives(["websocket:active"]) == ["websocket:empty"]
        assert await reopened.delete("websocket:empty") is True
        assert await reopened.archived_keys() == []
    finally:
        await reopened.aclose()

    manager = SessionManager(tmp_path / "archive_rollback")
    state = manager.state
    try:
        await state.import_archives([])
        for key in ("websocket:first", "websocket:fail"):
            await state.import_messages(key, [{"role": "user", "content": "saved"}])
        with sqlite3.connect(manager._store.path) as db:
            db.execute("""CREATE TRIGGER fail_archive BEFORE INSERT ON session_archives
                          WHEN NEW.key='websocket:fail'
                          BEGIN SELECT RAISE(ABORT, 'archive failed'); END""")
        with pytest.raises(sqlite3.IntegrityError, match="archive failed"):
            await state.set_archived(["websocket:first", "websocket:fail"], True)
        assert await state.archived_keys() == []
    finally:
        await state.aclose()


def test_every_transaction_uses_full_synchronous_and_foreign_keys(tmp_path):
    manager = SessionManager(tmp_path)
    for _ in range(2):
        with manager._store.transaction() as db:
            assert db.execute("PRAGMA synchronous").fetchone()[0] == 2
            assert db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
            assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_cold_history_survives_reopen_search_fork_and_continue(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    key = "websocket:cold"
    question = "a searchable question " * 200
    answer = "一段带有 Unicode 的回答。" * 500
    session = Session(key=key)
    session.add_message("user", question)
    session.add_message("assistant", answer)
    store.save(session)
    facts = [
        HistoryFact(HistoryKind.INPUT, {"text": question, "input_id": "first"}, "turn", "user", 1, 1000),
        HistoryFact(HistoryKind.ANSWER, {"text": answer}, "turn", "answer", 2, 1001),
        HistoryFact(HistoryKind.COMPLETION, {}, "turn", "complete", 3, 1002),
    ]
    store.append_history(key, facts, expected_generation=session.generation)

    def page(repository):
        return repository.project_history(key, lambda history: build_webui_thread_response(key, history=history))

    before = page(store)
    assert before and before["events"]
    cutoff = datetime.now().isoformat()
    store.set_archived([key], True)
    assert key not in store.archive_candidates(cutoff)
    cutoff = (datetime.now() + timedelta(seconds=30)).isoformat()
    assert key in store.archive_candidates(cutoff)
    assert store.compress_archived(key, cutoff)
    assert key not in store.archive_candidates(cutoff)

    reopened = SqliteSessionStore(tmp_path)
    reopened.initialize()
    assert page(reopened) == before
    assert reopened.load(key).messages == session.messages
    assert reopened.project_session_messages(key, lambda _, rows: [row["content"] for _, row in rows]) == [answer, question]
    assert reopened.project_history(key, lambda history: list(history.inputs_by_id("first")))[0][2] == facts[0]
    fork = Session(key="websocket:fork")
    reopened.save(fork)
    assert reopened.copy_history_prefix(key, fork, before_input=1)
    assert reopened.project_history(fork.key, lambda history: history.all_facts())[:-1] == facts

    reopened.set_archived([key], False)
    assert not reopened.compress_archived(key, cutoff)
    loaded = reopened.load(key)
    loaded.add_message("user", "continue")
    reopened.save(loaded, message_start=2)
    assert reopened.load(key).messages == [*session.messages, loaded.messages[-1]]
    reopened.append_history(key, [facts[0]], expected_generation=session.generation)
    assert reopened.project_history(key, lambda history: history.all_facts()) == facts


def test_child_requires_finished_task_and_still_archived_parent(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    parent = Session(key="websocket:parent")
    store.save(parent)
    child = Session(key="subagent:worker", metadata={
        "session_type": "subagent", "parent_session_key": parent.key,
        "subagent_task": {"state": "running", "origin_turn_id": "turn"},
    })
    child.add_message("user", "do some work " * 800)
    store.save(child)
    cutoff = (datetime.now() + timedelta(minutes=1)).isoformat()
    store.set_archived([parent.key], True)
    assert child.key not in store.archive_candidates(cutoff)
    child.metadata["subagent_task"].update(state="done", completed_at=1000.0)
    store.save(child)
    assert child.key in store.archive_candidates(cutoff)

    store.set_archived([parent.key], False)
    assert not store.compress_archived(child.key, cutoff)
    store.set_archived([parent.key], True)
    assert store.compress_archived(child.key, cutoff)
    assert store.load(child.key).messages == child.messages
    assert store.list_child_session_metadata(parent.key)[0]["metadata"] == child.metadata


def test_interrupted_archive_unit_leaves_history_intact_and_retries(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    session = Session(key="websocket:retry")
    session.add_message("user", "compressible " * 1000)
    store.save(session)
    store.set_archived([session.key], True)
    cutoff = (datetime.now() + timedelta(minutes=1)).isoformat()
    with store.transaction() as db:
        db.execute("""CREATE TRIGGER abort_archive BEFORE INSERT ON archive_progress
                      BEGIN SELECT RAISE(ABORT, 'interrupt'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="interrupt"):
        store.compress_archived(session.key, cutoff)
    assert store.load(session.key).messages == session.messages
    with store.transaction() as db:
        assert db.execute("SELECT typeof(record) FROM messages").fetchone()[0] == "text"
        db.execute("DROP TRIGGER abort_archive")
    assert store.compress_archived(session.key, cutoff)
    with store.transaction(write=False) as db:
        assert db.execute("SELECT typeof(record) FROM messages").fetchone()[0] == "blob"
    assert store.load(session.key).messages == session.messages


def _schema_session() -> Session:
    return Session(
        key="chat:extensions",
        messages=[{"role": "user", "content": "hello", "extension": {"source": "import"}}],
        metadata={
            "title": "Extended session",
            "extension": {"enabled": True},
            "runtime_checkpoint": {
                "phase": "final_response", "iteration": 1, "model": "gpt-test",
                "assistant_message": {"role": "assistant", "content": "checkpoint answer"},
                "completed_tool_results": [], "pending_tool_calls": [], "extension": {"step": 2},
            },
            "pending_user_followups": [{
                "id": "followup", "sender_id": "user", "chat_id": "extensions", "content": "next",
                "media": [], "metadata": {}, "extension": True,
            }],
        },
        provider_state=ProviderConversationState(
            kind="openai_responses", provider="openai", model="gpt-test", version=1,
            payload={"items": [], "extension": {"cursor": "opaque"}},
            pending_messages=[{"role": "assistant", "content": "pending", "extension": True}],
        ),
    )


def _database_snapshot(path: Path) -> tuple[int, str, str]:
    with closing(sqlite3.connect(path)) as db:
        return (
            db.execute("PRAGMA user_version").fetchone()[0],
            db.execute("PRAGMA journal_mode").fetchone()[0],
            "\n".join(db.iterdump()),
        )


def test_ordered_upgrades_preserve_records(tmp_path, monkeypatch):
    original = _schema_session()
    store = SqliteSessionStore(tmp_path)
    with closing(sqlite3.connect(store.path)) as db:
        schema = Path(__file__).with_name("fixtures") / "sqlite_v1.sql"
        db.executescript(schema.read_text(encoding="utf-8"))
    store.save(original)
    assert _database_snapshot(store.path)[0] == 1

    def add_archived(db: sqlite3.Connection) -> None:
        db.execute("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")

    def index_archived(db: sqlite3.Connection) -> None:
        db.execute("CREATE INDEX sessions_archived ON sessions(archived)")

    monkeypatch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", (
        *sqlite_store._SCHEMA_MIGRATIONS, add_archived, index_archived,
    ))
    upgraded = SqliteSessionStore(tmp_path)
    upgraded.initialize()
    assert _database_snapshot(store.path)[0] == len(sqlite_store._SCHEMA_MIGRATIONS)
    loaded = upgraded.load(original.key)
    assert loaded is not None
    assert loaded.messages == original.messages
    assert loaded.metadata == original.metadata
    assert loaded.provider_state == original.provider_state
    upgraded.save(loaded)

    reopened = SqliteSessionStore(tmp_path)
    reopened.initialize()
    roundtrip = reopened.load(original.key)
    assert roundtrip is not None
    assert roundtrip.messages == original.messages
    assert roundtrip.metadata == original.metadata
    assert roundtrip.provider_state == original.provider_state
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("SELECT archived FROM sessions").fetchall() == [(0,)]
        assert db.execute("SELECT name FROM sqlite_master WHERE name='sessions_archived'").fetchone()
        assert db.execute("SELECT value FROM storage_meta WHERE key='jsonl_import'").fetchone() == ("complete",)


def test_failed_upgrade_rolls_back_schema_version_and_records_then_can_retry(tmp_path, monkeypatch):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    original = _schema_session()
    store.save(original)
    before = _database_snapshot(store.path)
    migrations = sqlite_store._SCHEMA_MIGRATIONS

    def add_archived(db: sqlite3.Connection) -> None:
        db.execute("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")

    def fail_upgrade(db: sqlite3.Connection) -> None:
        db.execute("UPDATE sessions SET title='partial migration'")
        db.execute("CREATE TABLE migration_partial (value TEXT)")
        raise RuntimeError("migration interrupted")

    monkeypatch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", (
        *migrations, add_archived, fail_upgrade,
    ))
    with pytest.raises(RuntimeError, match="migration interrupted"):
        store.initialize()
    assert _database_snapshot(store.path) == before

    def complete_upgrade(db: sqlite3.Connection) -> None:
        db.execute("CREATE INDEX sessions_archived ON sessions(archived)")

    monkeypatch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", (
        *migrations, add_archived, complete_upgrade,
    ))
    store.initialize()
    assert _database_snapshot(store.path)[0] == len(sqlite_store._SCHEMA_MIGRATIONS)
    loaded = store.load(original.key)
    assert loaded is not None
    assert loaded.messages == original.messages
    assert loaded.metadata == original.metadata
    assert loaded.provider_state == original.provider_state


def test_added_columns_allow_all_session_write_paths(tmp_path, monkeypatch):
    def add_optional_columns(db: sqlite3.Connection) -> None:
        for table in ("storage_meta", "sessions", "messages", "checkpoints", "pending_inputs"):
            db.execute(f"ALTER TABLE {table} ADD COLUMN extension TEXT")
            db.execute(f"ALTER TABLE {table} ADD COLUMN format_version INTEGER NOT NULL DEFAULT 1")

    monkeypatch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", (
        *sqlite_store._SCHEMA_MIGRATIONS, add_optional_columns,
    ))
    store = SqliteSessionStore(tmp_path)
    store.initialize()

    store.import_archives([])
    created = _schema_session()
    created.key = "chat:new"
    store.save(created)
    created.add_message("assistant", "answer", extension={"keep": True})
    store.save(created, message_start=1)
    assert store.update_metadata(created.key, {"title": "Changed title"})
    current = store.load(created.key)
    assert current is not None
    current.metadata["runtime_checkpoint"]["extension"] = {"step": 3}
    store.save_runtime_checkpoint(current)
    store.replace_metadata(current.key, current.metadata)
    roundtrip = store.load(current.key)
    assert roundtrip is not None
    assert roundtrip.messages == created.messages
    assert roundtrip.metadata == current.metadata
    assert roundtrip.provider_state == current.provider_state
    with closing(sqlite3.connect(store.path)) as db:
        for table in ("storage_meta", "sessions", "messages", "checkpoints", "pending_inputs"):
            rows = db.execute(f"SELECT extension, format_version FROM {table}").fetchall()
            assert rows and all(row == (None, 1) for row in rows)


def test_checkpoint_preserves_newer_session_edits_and_queued_input(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    draft = _schema_session()
    store.save(draft)
    followup = dict(draft.metadata["pending_user_followups"][0], id="later", content="correction")
    assert store.update_metadata(draft.key, {"title": "Renamed", "pending_user_followups": [followup]})
    draft.metadata["runtime_checkpoint"]["iteration"] = 2
    with store.transaction() as db:
        db.execute("""CREATE TEMP TRIGGER keep_queue BEFORE DELETE ON pending_inputs
                      BEGIN SELECT RAISE(ABORT, 'checkpoint rewrote queued input'); END""")
        store.save_runtime_checkpoint(draft)

    stored = store.load(draft.key)
    assert stored is not None
    assert stored.metadata["title"] == "Renamed"
    assert stored.metadata["pending_user_followups"] == [followup]
    assert stored.metadata["runtime_checkpoint"]["iteration"] == 2


def test_future_schema_is_rejected_without_modifying_database(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    store.save(_schema_session())
    future_version = len(sqlite_store._SCHEMA_MIGRATIONS) + 1
    with closing(sqlite3.connect(store.path)) as db:
        db.execute("PRAGMA journal_mode = DELETE")
        db.execute(f"PRAGMA user_version = {future_version}")
    before = _database_snapshot(store.path)
    before_bytes = store.path.read_bytes()
    before_files = {path.name for path in tmp_path.iterdir()}

    with pytest.raises(RuntimeError, match=f"unsupported session database schema: {future_version}"):
        store.initialize()
    assert _database_snapshot(store.path) == before
    assert store.path.read_bytes() == before_bytes
    assert {path.name for path in tmp_path.iterdir()} == before_files


def test_missing_sqlite_json_support_is_rejected_before_database_changes(tmp_path, monkeypatch):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    store.save(_schema_session())
    with closing(sqlite3.connect(store.path)) as db:
        db.execute("PRAGMA journal_mode = DELETE")
    before = _database_snapshot(store.path)
    before_bytes = store.path.read_bytes()
    native_connect = sqlite3.connect

    class WithoutJson(sqlite3.Connection):
        def execute(self, sql, parameters=()):
            if "json_extract(" in sql:
                raise sqlite3.OperationalError("no such function: json_extract")
            return super().execute(sql, parameters)

    def connect(*args, **kwargs):
        return native_connect(*args, factory=WithoutJson, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", connect)
        with pytest.raises(RuntimeError, match="requires SQLite JSON support"):
            store.initialize()
    assert _database_snapshot(store.path) == before
    assert store.path.read_bytes() == before_bytes


def test_v4_archive_upgrade_removes_orphans_and_preserves_existing_membership(tmp_path, monkeypatch):
    store = SqliteSessionStore(tmp_path)
    with monkeypatch.context() as patch:
        patch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", sqlite_store._SCHEMA_MIGRATIONS[:3])
        store.initialize()
        original = _schema_session()
        store.save(original)
        store.save(Session(key="chat:empty-fork"))
        with store.transaction() as db:
            db.executemany(
                "INSERT INTO session_archives (key, archived_at) VALUES (?, ?)",
                [(key, "2026-11-01T12:00:00") for key in ("chat:extensions", "chat:empty-fork", "chat:draft")],
            )
            db.execute("INSERT INTO storage_meta (key, value) VALUES ('session_archives_imported', '1')")
    store.initialize()
    store.initialize()
    assert _database_snapshot(store.path)[0] == len(sqlite_store._SCHEMA_MIGRATIONS)
    assert store.archived_keys() == ["chat:empty-fork", "chat:extensions"]
    assert store.archives_imported()
    assert store.load("chat:extensions") == original
    with store.transaction(write=False) as db:
        assert [row[0] for row in db.execute("SELECT archived_at FROM session_archives")] == ["2026-11-01T12:00:00"] * 2
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
        with store.transaction() as db:
            db.execute("INSERT INTO session_archives VALUES ('chat:draft', 'now')")
    assert store.archived_keys() == ["chat:empty-fork", "chat:extensions"]


def test_archive_reference_allows_atomic_session_replacement_but_not_orphan_commit(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize()
    original = _schema_session()
    store.save(original)
    store.set_archived([original.key], True)
    with store.transaction(write=False) as db:
        archived_at = db.execute("SELECT archived_at FROM session_archives").fetchone()[0]
    store.set_archived([original.key, original.key, "chat:missing"], True)
    with store.transaction():
        assert store.delete(original.key, preserve_archive=True)
        store.save(Session(key=original.key))
    assert store.archived_keys() == [original.key]
    with store.transaction(write=False) as db:
        assert db.execute("SELECT archived_at FROM session_archives").fetchone()[0] == archived_at
    with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
        store.delete(original.key, preserve_archive=True)
    assert store.load(original.key) is not None
    assert store.archived_keys() == [original.key]
    assert store.delete(original.key)
    assert store.archived_keys() == []
