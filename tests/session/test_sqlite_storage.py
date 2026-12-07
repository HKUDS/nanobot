import asyncio
import json
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import tomllib
from pathlib import Path

import pytest
from packaging.version import Version

import nanobot.session.jsonl_migration as jsonl_migration
from nanobot.session.jsonl_migration import SUNSET_VERSION, WORKSPACE_BACKUP_DIR
from nanobot.session.location import SessionLocation
from nanobot.session.manager import Session, SessionManager
from nanobot.session.sqlite_store import SessionConflictError


def legacy(workspace: Path, key: str = "websocket:old", *, content: str = "hello") -> Path:
    directory = workspace / "sessions"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{SessionLocation.storage_key(key)}.jsonl"
    path.write_text(json.dumps({"_type": "metadata", "key": key, "metadata": {"title": "old"},
                               "last_archived": 0, "created_at": "2026-01-01T00:00:00",
                               "updated_at": "2026-01-01T00:00:00"}) + "\n" +
                    json.dumps({"role": "user", "content": content}) + "\n")
    return path


def test_migration_sunset_and_import_invariants(tmp_path):
    # Migration must be removed before the declared sunset version.
    version = tomllib.loads((Path(__file__).parents[2] / "pyproject.toml").read_text())["project"]["version"]
    assert SUNSET_VERSION == "0.5.1"
    assert Version(Version(version).base_version) < Version(SUNSET_VERSION), (
        f"Remove jsonl_migration, its initialization hook, and migration-only tests before {SUNSET_VERSION}"
    )

    # Import runs once and private sources remain unchanged; deleting prevents resurrection.
    workspace = tmp_path / "private_once" / "workspace"
    path = legacy(workspace)
    location = SessionLocation(workspace)
    path = path.replace(location.sessions_dir / path.name)
    original = path.read_bytes()
    manager = SessionManager(workspace)
    assert manager.read_session_snapshot("websocket:old").messages[0]["content"] == "hello"
    assert path.read_bytes() == original
    manager.delete_session("websocket:old")
    # Reopening must not resurrect deleted conversations, even if the source changes.
    path.write_text("broken legacy file")
    assert SessionManager(workspace).read_session_snapshot("websocket:old") is None

    # Unicode line separators and LF/CRLF variants are preserved losslessly.
    for label, newline, trailing_newline in (
        ("lf", "\n", True),
        ("crlf", "\r\n", True),
        ("lf-no-final-newline", "\n", False),
        ("crlf-no-final-newline", "\r\n", False),
    ):
        workspace = tmp_path / f"unicode_{label}" / "workspace"
        path = legacy(workspace, content="中文🙂\u0085NEL\u2028LS\u2029PS\nLF\rCR")
        records = [json.loads(line) for line in path.read_text(encoding="utf-8").split("\n")
                   if line.strip()]
        records.append({"role": "assistant", "content": "reply\u2029\u2028\u0085"})
        lines = [json.dumps(record, ensure_ascii=False) for record in records]
        lines[1:1] = ["", " \t"]
        original = (newline.join(lines) + (newline if trailing_newline else "")).encode("utf-8")
        path.write_bytes(original)

        manager = SessionManager(workspace)
        expected = records[1:]
        assert manager.read_session_snapshot("websocket:old").messages == expected, label
        assert not path.exists(), label
        assert (manager.sessions_dir / WORKSPACE_BACKUP_DIR / path.name).read_bytes() == original, label
        reopened = SessionManager(workspace)
        assert reopened.read_session_snapshot("websocket:old").messages == expected, label

    # Migration preserves checkpoint content, backup bytes, and original mtimes.
    workspace = tmp_path / "checkpoint" / "workspace"
    path = legacy(workspace)
    checkpoint = {
        "version": 1, "session_key": "websocket:old", "base_message_count": 1,
        "base_updated_at": "2026-01-01T00:00:00",
        "checkpoint": {"messages": [{"role": "assistant", "content": "partial"}]},
        "provider_state": None,
    }
    checkpoint_path = path.with_suffix(".checkpoint.json")
    checkpoint_path.write_text(json.dumps(checkpoint))
    original, original_checkpoint = path.read_bytes(), checkpoint_path.read_bytes()
    original_mtime, checkpoint_mtime = path.stat().st_mtime_ns, checkpoint_path.stat().st_mtime_ns
    manager = SessionManager(workspace)
    assert manager.get_or_create("websocket:old").metadata["runtime_checkpoint"] == checkpoint["checkpoint"]
    backup = manager.sessions_dir / WORKSPACE_BACKUP_DIR
    assert (backup / path.name).read_bytes() == original
    assert (backup / checkpoint_path.name).read_bytes() == original_checkpoint
    assert (backup / path.name).stat().st_mtime_ns == original_mtime
    assert (backup / checkpoint_path.name).stat().st_mtime_ns == checkpoint_mtime
    assert not path.exists() and not checkpoint_path.exists()

    # Identical workspace and private copies are imported once and cleaned up idempotently.
    for with_checkpoint in (False, True):
        case_dir = tmp_path / f"identical_{with_checkpoint}"
        workspace = case_dir / "workspace"
        root = case_dir / "root"
        source = legacy(workspace, key="chat:a")
        sources = [source]
        if with_checkpoint:
            cp = source.with_suffix(".checkpoint.json")
            cp.write_text(json.dumps({
                "version": 1, "session_key": "chat:a", "base_message_count": 1,
                "base_updated_at": "2026-01-01T00:00:00",
                "checkpoint": {"messages": [{"role": "assistant", "content": "partial"}]},
            }))
            sources.append(cp)
        location = SessionLocation(workspace, sessions_root=root)
        originals = {src.name: src.read_bytes() for src in sources}
        for src in sources:
            shutil.copy2(src, location.sessions_dir / src.name)

        for _ in range(2):
            manager = SessionManager(workspace, sessions_root=root)
            assert len(manager.list_sessions()) == 1
            session = manager.read_session_snapshot("chat:a")
            assert [message["content"] for message in session.messages] == ["hello"]
            if with_checkpoint:
                assert session.metadata["runtime_checkpoint"]["messages"][0]["content"] == "partial"
        for src in sources:
            assert not src.exists()
            assert (location.sessions_dir / src.name).read_bytes() == originals[src.name]
            assert (location.sessions_dir / WORKSPACE_BACKUP_DIR / src.name).read_bytes() == originals[src.name]


def test_migration_rejects_corrupt_or_conflicting_sources(tmp_path):
    # Invalid JSONL file rolls back entire migration; removing it allows retry.
    workspace = tmp_path / "invalid_source" / "workspace"
    path = legacy(workspace)
    original = path.read_bytes()
    bad = path.parent / "zz-invalid.jsonl"
    bad.write_text("not json")
    with pytest.raises(RuntimeError, match="migration failed"):
        SessionManager(workspace)
    assert path.read_bytes() == original
    bad.unlink()
    manager = SessionManager(workspace)
    assert len(manager.list_sessions()) == 1
    assert not path.exists()
    assert (manager.sessions_dir / WORKSPACE_BACKUP_DIR / path.name).read_bytes() == original

    # Duplicate top-level JSON keys abort entire migration before creating tables.
    case_dir = tmp_path / "dup_top"
    workspace = case_dir / "workspace"
    root = case_dir / "root"
    path = legacy(workspace)
    path.write_text(
        '{"_type":"metadata","key":"chat:a","key":"chat:b",'
        '"metadata":{},"created_at":"2026-01-01T00:00:00",'
        '"updated_at":"2026-01-01T00:00:00"}\n',
        encoding="utf-8",
    )
    with pytest.raises(RuntimeError, match="migration failed"):
        SessionManager(workspace, sessions_root=root)
    database = next(root.glob("*/sessions.sqlite3"))
    with sqlite3.connect(database) as db:
        tables = {
            row[0]
            for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "sessions" not in tables
        assert "storage_meta" not in tables

    # Nested duplicate JSON keys abort migration.
    case_dir = tmp_path / "dup_nested"
    workspace = case_dir / "workspace"
    path = legacy(workspace)
    path.write_text(
        '{"_type":"metadata","key":"chat:a","metadata":{"title":"a","title":"b"},'
        '"created_at":"2026-01-01T00:00:00",'
        '"updated_at":"2026-01-01T00:00:00"}\n',
        encoding="utf-8",
    )
    with pytest.raises(RuntimeError, match="migration failed"):
        SessionManager(workspace, sessions_root=case_dir / "root")

    # Duplicate provider_state record aborts migration.
    case_dir = tmp_path / "second_provider"
    workspace = case_dir / "workspace"
    path = legacy(workspace)
    state = {
        "kind": "responses",
        "provider": "openai",
        "model": "gpt-test",
        "version": 1,
        "payload": {"secret": "opaque"},
        "pending_messages": [],
    }
    with path.open("a", encoding="utf-8") as handle:
        record = json.dumps({"_type": "provider_state", "state": state})
        handle.write(record + "\n" + record + "\n")
    with pytest.raises(RuntimeError, match="migration failed"):
        SessionManager(workspace, sessions_root=case_dir / "root")

    # Duplicate workspace/private sources with different timestamps abort until resolved.
    case_dir = tmp_path / "dup_timestamps"
    workspace = case_dir / "workspace"
    root = case_dir / "root"
    source = legacy(workspace, key="chat:a")
    location = SessionLocation(workspace, sessions_root=root)
    duplicate = location.sessions_dir / source.name
    duplicate.write_text(
        source.read_text(encoding="utf-8").replace(
            '"updated_at": "2026-01-01T00:00:00"',
            '"updated_at": "2026-01-02T00:00:00"',
        ),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeError, match="migration failed"):
        SessionManager(workspace, sessions_root=root)
    duplicate.unlink()
    manager = SessionManager(workspace, sessions_root=root)
    assert manager.read_session_snapshot("chat:a") is not None

    # Corrupt migration marker fails closed without importing new legacy files.
    case_dir = tmp_path / "corrupt_marker"
    workspace = case_dir / "workspace"
    root = case_dir / "root"
    manager = SessionManager(workspace, sessions_root=root)
    with sqlite3.connect(manager._store.path) as db:
        db.execute("UPDATE storage_meta SET value='corrupt' WHERE key='jsonl_import'")
    legacy(workspace, key="chat:must-not-import")
    with pytest.raises(RuntimeError, match="invalid JSONL migration marker"):
        SessionManager(workspace, sessions_root=root)
    with sqlite3.connect(manager._store.path) as db:
        assert db.execute(
            "SELECT count(*) FROM sessions WHERE key='chat:must-not-import'"
        ).fetchone()[0] == 0


async def test_workspace_migration_isolates_raw_private_records(tmp_path):
    from nanobot.agent.tools.filesystem import ReadFileTool
    from nanobot.agent.tools.sessions import ReadSessionTool
    from nanobot.providers.base import ProviderConversationState

    workspace = tmp_path / "workspace"
    path = legacy(workspace)
    provider = ProviderConversationState(
        kind="openai_responses", provider="openai", model="gpt-test", version=1,
        payload={"items": [{"encrypted_content": "private-provider-state"}]},
    )
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"_type": "provider_state", "state": provider.to_private_record()}) + "\n")
        handle.write(json.dumps({"role": "tool", "tool_call_id": "call", "content": "private-tool-output"}) + "\n")
    original = path.read_bytes()
    manager = SessionManager(workspace)
    backup = manager.sessions_dir / WORKSPACE_BACKUP_DIR / path.name
    assert not path.exists()
    assert backup.read_bytes() == original
    if sys.platform != "win32":
        assert backup.stat().st_mode & 0o777 == 0o600
        assert backup.parent.stat().st_mode & 0o777 == 0o700

    public = await ReadSessionTool(manager).execute(session_key="websocket:old")
    assert "private-provider-state" not in public and "private-tool-output" not in public
    tool = ReadFileTool(workspace=workspace, allowed_dir=workspace, restrict_to_workspace=True)
    assert (await tool.execute(path=str(path))).is_error
    blocked = await tool.execute(path=str(backup))
    assert blocked.is_error and "outside allowed directory" in blocked
    manager.delete_session("websocket:old")
    assert SessionManager(workspace).read_session_snapshot("websocket:old") is None
    assert backup.read_bytes() == original


def test_workspace_migration_recovery_after_interruptions(tmp_path, monkeypatch):
    # Restart finishes workspace isolation after SQLite import commit.
    case_dir = tmp_path / "after_commit"
    workspace = case_dir / "workspace"
    root = case_dir / "root"
    path = legacy(workspace)
    original = path.read_bytes()
    location = SessionLocation(workspace, sessions_root=root)

    def interrupted(*_args):
        raise RuntimeError("interrupted after import commit")

    with monkeypatch.context() as patch:
        patch.setattr(jsonl_migration, "finish_workspace_migration", interrupted)
        with pytest.raises(RuntimeError, match="interrupted after import commit"):
            SessionManager(workspace, sessions_root=root)
    assert path.read_bytes() == original
    with sqlite3.connect(location.sessions_dir / "sessions.sqlite3") as db:
        assert db.execute("SELECT count(*) FROM sessions").fetchone()[0] == 1
        assert db.execute("SELECT value FROM storage_meta WHERE key='jsonl_import'").fetchone()[0] == "complete"
    manager = SessionManager(workspace, sessions_root=root)
    assert len(manager.list_sessions()) == 1
    assert not path.exists()
    assert (manager.sessions_dir / WORKSPACE_BACKUP_DIR / path.name).read_bytes() == original

    # Backup write failure retains sources and retries cleanly on next open.
    workspace = tmp_path / "backup_fail" / "workspace"
    path = legacy(workspace)
    original = path.read_bytes()

    def failed_backup(*_args):
        raise OSError("backup storage unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(jsonl_migration, "_write_backup", failed_backup)
        with pytest.raises(RuntimeError, match="Could not move legacy sessions"):
            SessionManager(workspace)
    assert path.read_bytes() == original
    manager = SessionManager(workspace)
    assert not path.exists()
    assert (manager.sessions_dir / WORKSPACE_BACKUP_DIR / path.name).read_bytes() == original

    # Partial source removal completes on restart while keeping both backups intact.
    workspace = tmp_path / "partial_unlink" / "workspace"
    path = legacy(workspace)
    checkpoint_path = path.with_suffix(".checkpoint.json")
    checkpoint_path.write_text(json.dumps({"version": 1}))
    original, original_checkpoint = path.read_bytes(), checkpoint_path.read_bytes()
    original_unlink = Path.unlink

    def interrupted_unlink(target, *args, **kwargs):
        if target == checkpoint_path:
            raise OSError("interrupted checkpoint removal")
        return original_unlink(target, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", interrupted_unlink)
        with pytest.raises(RuntimeError, match="Could not move legacy sessions"):
            SessionManager(workspace)
    assert not path.exists()
    assert checkpoint_path.read_bytes() == original_checkpoint
    manager = SessionManager(workspace)
    assert len(manager.list_sessions()) == 1
    assert not checkpoint_path.exists()
    backup = manager.sessions_dir / WORKSPACE_BACKUP_DIR
    assert (backup / path.name).read_bytes() == original
    assert (backup / checkpoint_path.name).read_bytes() == original_checkpoint

    # Durable directory fsync failure keeps failing across restarts until fsync succeeds.
    workspace = tmp_path / "fsync_fail" / "workspace"
    path = legacy(workspace)
    original = path.read_bytes()
    original_sync = SessionLocation.fsync_directory

    def unavailable_directory_sync(directory):
        if directory == path.parent:
            raise OSError("source directory flush unavailable")
        original_sync(directory)

    with monkeypatch.context() as patch:
        patch.setattr(SessionLocation, "fsync_directory", staticmethod(unavailable_directory_sync))
        for _ in range(2):
            with pytest.raises(RuntimeError, match="Could not move legacy sessions"):
                SessionManager(workspace)
            assert not path.exists()
    manager = SessionManager(workspace)
    assert len(manager.list_sessions()) == 1
    assert (manager.sessions_dir / WORKSPACE_BACKUP_DIR / path.name).read_bytes() == original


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
