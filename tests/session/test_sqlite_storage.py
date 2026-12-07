import asyncio
import sqlite3
import subprocess
import sys
import threading
import time

import pytest

from nanobot.session.location import SessionLocation
from nanobot.session.manager import Session, SessionManager
from nanobot.session.sqlite_store import SessionConflictError


def test_opening_sqlite_leaves_old_session_files_alone(tmp_path):
    workspace = tmp_path / "workspace"
    location = SessionLocation(workspace, sessions_root=tmp_path / "private")
    old_files = [workspace / "sessions" / "old.jsonl", location.sessions_dir / "old.jsonl"]
    for path in old_files:
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"untouched pre-0.4 backup\n")
    for _ in range(2):
        manager = SessionManager(workspace, sessions_root=tmp_path / "private")
        assert manager.read_session_snapshot("websocket:old") is None
        assert all(path.read_bytes() == b"untouched pre-0.4 backup\n" for path in old_files)


def test_sync_store_conflicts_rollback_and_version_tokens(tmp_path, monkeypatch):
    # Stale administrative save is rejected without overwriting newer state.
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

    # Failed write transaction rolls back rows across every storage table.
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

    # Committed version tracks edits and session replacement without decoding payload blobs.
    manager = SessionManager(tmp_path / "version_token")
    key = "websocket:version"
    assert manager.read_session_version(key) is None
    session = manager.get_or_create(key)
    session.messages = [{"role": "user", "content": "first"}]
    manager.save(session)
    first = manager.read_session_version(key)
    assert first == (session.generation, session.revision)
    # Administrative edits may preserve updated_at, so it is not a version token.
    session.messages[0]["content"] = "edited"
    manager.save(session)
    second = manager.read_session_version(key)
    assert second == (first[0], first[1] + 1)
    assert manager.read_session_metadata(key)["updated_at"] == session.updated_at.isoformat()
    manager.delete_session(key)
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
    # Metadata updates preserve a running turn and clear pending_user_turn on finish.
    state = SessionManager(tmp_path / "metadata_turn").state
    try:
        draft = await state.get("chat:a")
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
    finally:
        await state.aclose()

    # Reset rejects late turn finish and checkpoint writes.
    state = SessionManager(tmp_path / "reset_late").state
    try:
        draft = await state.get("chat:a")
        draft.add_message("user", "hello")
        await state.prepare_input(draft)
        await state.reset(draft.key)
        draft.add_message("assistant", "late")
        with pytest.raises(SessionConflictError):
            await state.finish_turn(draft)
        with pytest.raises(SessionConflictError):
            await state.checkpoint_view(draft, {"step": 2})
        assert (await state.get(draft.key)).messages == []
    finally:
        await state.aclose()

    # Detached reads do not publish local mutations back to stored state.
    state = SessionManager(tmp_path / "detached").state
    try:
        await state.import_messages("chat:a", [{"role": "user", "content": "hello"}])
        draft = await state.get("chat:a")
        draft.messages[0]["content"] = "edited"
        draft.metadata["title"] = "unsaved"
        loaded = await state.get("chat:a")
        assert loaded.messages[0]["content"] == "hello"
        assert "title" not in loaded.metadata
    finally:
        await state.aclose()

    # Checkpointing does not rewrite existing message rows.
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

    # Database write lock does not block the asyncio event loop.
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

    # Existing session reads do not wait for another session's write lock.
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

    # Closing one owner preserves another owner's connections.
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

    # Synchronous mutations are rejected once the async owner binds.
    manager = SessionManager(tmp_path / "sync_rejected")
    state = manager.state
    try:
        await state.get("chat:a")
        with pytest.raises(RuntimeError, match="async owner"):
            manager.delete_session("chat:a")
        with pytest.raises(RuntimeError, match="async owner"):
            manager.update_session_metadata("chat:a", {"title": "bypass"})
    finally:
        await state.aclose()

    # Large draft copy and publication execute on the owner worker thread, not the event loop.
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
    # Cancelling an accepted write settles it cleanly and aclose rejects subsequent operations.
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

    # Concurrent read and delete serialize without leaving a cache ghost.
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
        assert state.peek("chat:a") is None
        assert manager.read_session_snapshot("chat:a") is None
    finally:
        await state.aclose()


async def test_generation_guards_deletion_and_transient_discard(tmp_path):
    # Late metadata mutation and summary commit cannot resurrect a deleted session.
    state = SessionManager(tmp_path / "late_meta_summary").state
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
    finally:
        await state.aclose()

    # Update commands on missing keys fail without creating sessions.
    manager = SessionManager(tmp_path / "missing_cmds")
    state = manager.state
    try:
        with pytest.raises(SessionConflictError, match="does not exist"):
            await state.update_metadata("chat:missing", {"title": "late"})
        with pytest.raises(SessionConflictError, match="does not exist"):
            await state.record_delivery(
                "chat:missing", "late", {}, expected_generation="deleted-generation",
            )
        assert manager.read_session_snapshot("chat:missing") is None
    finally:
        await state.aclose()

    # Delete rejects late delivery and metadata updates targeting the deleted generation.
    manager = SessionManager(tmp_path / "delete_late")
    state = manager.state
    try:
        session = await state.get("chat:a")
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
    finally:
        await state.aclose()

    # Old generation cannot deliver into a recreated session under the same key.
    manager = SessionManager(tmp_path / "recreated_key")
    state = manager.state
    try:
        old = await state.get("chat:a")
        assert await state.delete(old.key, expected_generation=old.generation)
        current = await state.get(old.key)
        assert current.generation != old.generation
        with pytest.raises(SessionConflictError, match="replaced session"):
            await state.record_delivery(
                old.key, "old result", {}, expected_generation=old.generation,
            )
        loaded = await state.read(old.key)
        assert loaded is not None and loaded.messages == []
    finally:
        await state.aclose()

    # Discarded transient session rejects late delivery and never becomes durable.
    manager = SessionManager(tmp_path / "discarded_transient")
    state = manager.state
    try:
        transient = await state.register_transient("temporary:a")
        await state.discard(transient.key)
        with pytest.raises(SessionConflictError):
            await state.record_delivery(
                transient.key, "private late result", {}, expected_generation=transient.generation,
            )
        assert manager.read_session_snapshot(transient.key) is None
    finally:
        await state.aclose()

    # Delivery requires an explicit non-empty generation token.
    state = SessionManager(tmp_path / "nonempty_gen").state
    try:
        session = await state.get("chat:a")
        with pytest.raises(ValueError, match="requires a session generation"):
            await state.record_delivery(session.key, "unguarded", {}, expected_generation="")
        await state.record_delivery(
            session.key, "current", {}, expected_generation=session.generation,
        )
        assert [message["content"] for message in (await state.get(session.key)).messages] == [
            "current",
        ]
    finally:
        await state.aclose()


async def test_archive_lifecycle_and_atomic_batch_rollback(tmp_path):
    # Archive state survives reopen for persisted sessions only and resists re-import resurrection.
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
        # A repeated legacy import must not revive a restored session.
        assert await reopened.import_archives(["websocket:active"]) == ["websocket:empty"]
        assert await reopened.delete("websocket:empty") is True
        assert await reopened.archived_keys() == []
    finally:
        await reopened.aclose()

    # Archive batch rolls back completely on database failure.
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
