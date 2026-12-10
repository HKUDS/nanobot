import asyncio
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from pathlib import Path
from threading import Event, Thread

import pytest

from nanobot.session.manager import SessionManager
from nanobot.session.session_handles import (
    SESSION_HANDLE_METADATA_KEY,
    SessionHandleResolver,
    allocate_session_handle_name,
    normalize_session_handle,
)
from nanobot.session.types import SESSION_TYPE_KEY, SessionType


def _persist(manager: SessionManager, key: str) -> None:
    manager.save(manager.get_or_create(key))


def _by_key(manager: SessionManager) -> dict[str, str]:
    return {
        handle.session_key: handle.name
        for handle in SessionHandleResolver(manager).list_all()
    }


def test_handle_allocation_normalization_stability_and_reuse(tmp_path: Path) -> None:
    # Allocator produces distinct 4-char pronounceable names without doubled syllables.
    used: set[str] = set()
    for _ in range(100):
        name = allocate_session_handle_name(used)
        assert name not in used
        assert name.isalpha()
        assert len(name) == 4
        assert name[:2] != name[2:]
        used.add(name)

    # Normalization accepts optional '@' prefix and rejects invalid handles.
    assert normalize_session_handle("LUMA") == "luma"
    assert normalize_session_handle("@LUMA") == "luma"
    for invalid in ("aa", "not-a-handle"):
        with pytest.raises(ValueError, match="invalid"):
            normalize_session_handle(invalid)

    # Handle is pronounceable, stable, stored in session metadata (not a sidecar json),
    # stable when new sessions are added, resolvable by @name, and reused after deletion.
    stability_dir = tmp_path / "stability"
    stability_dir.mkdir()
    manager = SessionManager(stability_dir)
    _persist(manager, "websocket:first")

    first = SessionHandleResolver(manager).handle_for_session("websocket:first")
    second = SessionHandleResolver(manager).handle_for_session("websocket:first")
    assert first is not None
    assert first == second
    assert first.id.startswith("handle_")
    assert len(first.name) == 4
    assert first.name.isalpha()
    assert "websocket" not in str(first.public_payload())
    metadata = manager.read_session_metadata("websocket:first")
    assert metadata is not None
    assert metadata["metadata"][SESSION_HANDLE_METADATA_KEY] == first.name
    assert not (manager.sessions_dir / "session_handles.json").exists()

    _persist(manager, "telegram:second")
    resolver = SessionHandleResolver(manager)
    handles = resolver.list_all()
    by_key = {handle.session_key: handle.name for handle in handles}
    assert by_key["websocket:first"] == first.name
    assert set(by_key) == {"websocket:first", "telegram:second"}
    assert len(set(by_key.values())) == 2
    for handle in handles:
        assert resolver.resolve(f"@{handle.name}") == handle
    assert resolver.resolve("@zzzz") is None

    assert manager.delete_session("websocket:first")
    _persist(manager, "websocket:third")
    reused_handles = _by_key(manager)
    assert "websocket:first" not in reused_handles
    assert reused_handles["websocket:third"] == first.name
    reused = resolver.resolve(f"@{first.name}")
    assert reused is not None
    assert reused.session_key == "websocket:third"

    # Allocating a handle does not populate the SessionManager in-memory cache.
    cache_dir = tmp_path / "cache"
    workspace = cache_dir / "workspace"
    sessions_root = cache_dir / "sessions"
    writer = SessionManager(workspace, sessions_root=sessions_root)
    _persist(writer, "websocket:shared")
    resolver_manager = SessionManager(workspace, sessions_root=sessions_root)

    assert resolver_manager.get_cached("websocket:shared") is None
    assert (
        SessionHandleResolver(resolver_manager).handle_for_session("websocket:shared")
        is not None
    )
    assert resolver_manager.get_cached("websocket:shared") is None


def test_session_type_registration_and_private_handle_isolation(tmp_path: Path) -> None:
    # Owner registration controls handle allocation without disturbing existing handles.
    reg_dir = tmp_path / "registration"
    reg_dir.mkdir()
    manager = SessionManager(reg_dir)
    _persist(manager, "websocket:conversation")
    for kind in ("review", "scratch"):
        session = manager.get_or_create(f"internal:{kind}")
        session.metadata[SESSION_TYPE_KEY] = kind
        manager.save(session)
    resolver = SessionHandleResolver(manager)
    before = resolver.handle_for_session("websocket:conversation")
    assert {handle.session_key for handle in resolver.list_all()} == {"websocket:conversation"}

    manager.types.register(SessionType("review", needs_handle=True, public_history=True))
    manager.types.register(SessionType("scratch", needs_handle=False, public_history=False))
    assert resolver.handle_for_session("internal:review") is not None
    assert resolver.handle_for_session("internal:scratch") is None
    assert resolver.handle_for_session("websocket:conversation") == before

    # Private session types cannot be resolved through a previously allocated handle.
    private_dir = tmp_path / "private"
    private_dir.mkdir()
    private_manager = SessionManager(private_dir)
    _persist(private_manager, "internal:private")
    private_resolver = SessionHandleResolver(private_manager)
    old_handle = private_resolver.handle_for_session("internal:private")
    assert old_handle is not None
    session = private_manager.get_or_create("internal:private")
    session.metadata[SESSION_TYPE_KEY] = "private"
    private_manager.save(session)
    private_manager.types.register(
        SessionType("private", needs_handle=False, public_history=False)
    )
    assert private_resolver.resolve(old_handle.name) is None
    assert private_resolver.handle_for_session(session.key) is None

    reopened = SessionManager(private_dir)
    assert SessionHandleResolver(reopened).list_all() == []


def test_concurrent_handle_resolution_and_shared_snapshot_lock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Concurrent resolvers produce identical snapshots with no duplicate handles.
    concurrent_dir = tmp_path / "concurrent"
    concurrent_dir.mkdir()
    manager = SessionManager(concurrent_dir)
    for index in range(8):
        _persist(manager, f"websocket:{index}")

    with ThreadPoolExecutor(max_workers=4) as pool:
        snapshots = list(
            pool.map(
                lambda _: SessionHandleResolver(manager).list_all(),
                range(8),
            )
        )

    expected = [(handle.name, handle.session_key) for handle in snapshots[0]]
    assert all(
        [(handle.name, handle.session_key) for handle in snapshot] == expected
        for snapshot in snapshots
    )
    assert len({handle.name for handle in snapshots[0]}) == 8

    # Session snapshot listing and handle sync share a single lock with deletion.
    lock_dir = tmp_path / "shared_lock"
    lock_dir.mkdir()
    lock_manager = SessionManager(lock_dir)
    _persist(lock_manager, "websocket:first")
    _persist(lock_manager, "websocket:second")
    resolver = SessionHandleResolver(lock_manager)
    resolver.list_all()
    snapshot_taken = Event()
    release_snapshot = Event()
    original_list = lock_manager.list_handle_metadata

    def paused_list():
        rows = original_list()
        snapshot_taken.set()
        assert release_snapshot.wait(timeout=2)
        return rows

    with monkeypatch.context() as mp:
        mp.setattr(lock_manager, "list_handle_metadata", paused_list)
        with ThreadPoolExecutor(max_workers=2) as pool:
            old_sync = pool.submit(resolver.list_all)
            assert snapshot_taken.wait(timeout=2)
            deletion = pool.submit(lock_manager.delete_session, "websocket:first")
            with pytest.raises(FutureTimeout):
                deletion.result(timeout=0.05)
            release_snapshot.set()
            old_sync.result(timeout=2)
            assert deletion.result(timeout=2)


async def test_runtime_existing_handles_do_not_wait_for_an_external_write_lock(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    state = manager.state
    await state.get("websocket:existing")
    expected = await state.ensure_session_handles()
    ready, release = Event(), Event()

    def hold():
        with sqlite3.connect(manager._store.path) as db:
            db.execute("BEGIN IMMEDIATE")
            ready.set()
            assert release.wait(5)

    thread = Thread(target=hold)
    thread.start()
    try:
        assert await asyncio.to_thread(ready.wait, 2)
        assert await asyncio.wait_for(state.ensure_session_handles(), timeout=2) == expected
    finally:
        release.set()
        thread.join()
        await state.aclose()
