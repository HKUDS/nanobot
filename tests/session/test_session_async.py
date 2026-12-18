import asyncio
import sqlite3
import threading

import pytest
from agent.session_helpers import peek_session

from nanobot.bus.events import InboundMessage
from nanobot.session.manager import SessionManager
from nanobot.session.state import SessionOperationQueueFullError, SessionState


async def test_followup_routing_initialization_and_conflict_guards(tmp_path, monkeypatch):
    from nanobot.session.recovery import pending_followups
    from nanobot.session.sqlite_store import SessionConflictError

    # Non-websocket channels never touch session storage for follow-ups.
    for channel in ("cli", "telegram", "system"):
        case_dir = tmp_path / f"non_ws_{channel}"
        case_dir.mkdir()
        manager = SessionManager(case_dir)

        def unexpected_transaction(*args, **kwargs):
            pytest.fail("a non-recoverable follow-up must not access session storage")

        with monkeypatch.context() as mp:
            mp.setattr(manager._store, "transaction", unexpected_transaction)
            state = manager.state
            try:
                assert (
                    await state.queue_followup(
                        f"{channel}:chat",
                        InboundMessage(channel=channel, sender_id="u", chat_id="chat", content="follow-up"),
                    )
                    is None
                )
            finally:
                await state.aclose()

    # Follow-up can initialize first turn but cannot revive a deleted session.
    init_dir = tmp_path / "init_delete"
    init_dir.mkdir()
    state = SessionManager(init_dir).state
    try:
        message = InboundMessage(channel="websocket", sender_id="u", chat_id="a", content="second")
        assert await state.queue_followup("websocket:a", message)
        session = await state.get("websocket:a")
        assert [item.content for item in pending_followups(session)] == ["second"]
        await state.delete(session.key)
        with pytest.raises(SessionConflictError, match="existing session"):
            await state.queue_followup(session.key, message)
        assert await state.read(session.key) is None
    finally:
        await state.aclose()

    # Follow-up rejects discarded or replaced transient generations.
    gen_dir = tmp_path / "generation_guard"
    gen_dir.mkdir()
    state = SessionManager(gen_dir).state
    try:
        session = await state.register_transient("websocket:private")
        message = InboundMessage(
            channel="websocket",
            sender_id="u",
            chat_id="private",
            content="private",
            require_existing_session=True,
            session_generation=session.generation,
        )
        await state.discard(session.key)
        with pytest.raises(SessionConflictError, match="existing session"):
            await state.queue_followup(session.key, message)
        replacement = await state.register_transient(session.key)
        with pytest.raises(SessionConflictError, match="replaced session"):
            await state.queue_followup(session.key, message)
        assert (await state.get(replacement.key)).metadata == {}
    finally:
        await state.aclose()


async def test_ordering_barriers_cancellation_and_error_recovery(tmp_path, monkeypatch):
    # Writes run in submission order.
    d1 = tmp_path / "submission_order"
    d1.mkdir()
    state = SessionManager(d1).state
    try:
        await state.get("chat:a")
        await asyncio.gather(*(state.update_metadata("chat:a", {"title": str(i)}) for i in range(50)))
        assert (await state.get("chat:a")).metadata["title"] == "49"
    finally:
        await state.aclose()

    # Global barrier orders both sides of admission.
    d2 = tmp_path / "global_barrier"
    d2.mkdir()
    state = SessionManager(d2).state
    started, release = threading.Event(), threading.Event()
    order = []

    def first():
        started.set()
        assert release.wait(5)
        order.append("first")

    tasks = [asyncio.create_task(state._execute("chat:a", first))]
    try:
        assert await asyncio.to_thread(started.wait, 2)
        tasks.append(asyncio.create_task(state._execute(None, lambda: order.append("barrier"))))
        await asyncio.sleep(0)
        tasks.append(asyncio.create_task(state._execute("chat:b", lambda: order.append("later"))))
        await asyncio.sleep(0)
        assert state._admitted == 3
        assert order == []
        release.set()
        await asyncio.gather(*tasks)
        assert order == ["first", "barrier", "later"]
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        await state.aclose()

    # Failed predecessor does not poison same-key queue or global barrier.
    d3 = tmp_path / "failed_predecessor"
    d3.mkdir()
    state = SessionManager(d3).state
    order3 = []
    try:
        def fail():
            raise ValueError("injected")

        failed = asyncio.create_task(state._execute("chat:a", fail))
        same_key = asyncio.create_task(state._execute("chat:a", lambda: order3.append("same")))
        barrier = asyncio.create_task(state._execute(None, lambda: order3.append("barrier")))
        results = await asyncio.gather(failed, same_key, barrier, return_exceptions=True)
        assert isinstance(results[0], ValueError)
        assert results[1:] == [None, None]
        assert order3 == ["same", "barrier"]
        assert state._admitted == 0
        assert state._key_tails == {}
        assert state._global_tail is None
    finally:
        await state.aclose()

    # Cancelling task before coroutine starts submits no command.
    d4 = tmp_path / "cancel_before_start"
    d4.mkdir()
    state = SessionManager(d4).state
    try:
        task = asyncio.create_task(state.get("chat:unaccepted"))
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert state._admitted == 0
        assert await state.read("chat:unaccepted") is None
    finally:
        await state.aclose()

    # Transient SQLite connection open failure does not poison the owner.
    d5 = tmp_path / "connect_failure"
    d5.mkdir()
    state = SessionManager(d5).state
    connect = sqlite3.connect
    first_call = True

    def fail_first(*args, **kwargs):
        nonlocal first_call
        if first_call:
            first_call = False
            raise sqlite3.OperationalError("database is locked")
        return connect(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(sqlite3, "connect", fail_first)
        try:
            with pytest.raises(sqlite3.OperationalError, match="database is locked"):
                await state.get("chat:retry")
            assert state._admitted == 0
            draft = await state.get("chat:retry")
            draft.add_message("user", "accepted after lock was released")
            await state.prepare_input(draft)
            assert (await state.get(draft.key)).messages[-1]["content"] == "accepted after lock was released"
        finally:
            await state.aclose()


async def test_close_drain_timeout_and_backpressure(tmp_path, monkeypatch):
    # Close drains accepted operations and rejects late submissions.
    d1 = tmp_path / "close_drain"
    d1.mkdir()
    manager = SessionManager(d1)
    state = manager.state
    await state.get("chat:a")
    started, release = threading.Event(), threading.Event()
    original = manager._store.replace_metadata

    def blocked_drain(key, metadata, **kwargs):
        started.set()
        release.wait(5)
        return original(key, metadata, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(manager._store, "replace_metadata", blocked_drain)
        task = asyncio.create_task(state.update_metadata("chat:a", {"title": "committed"}))
        assert await asyncio.to_thread(started.wait, 2)
        close = asyncio.create_task(state.aclose())
        await asyncio.sleep(0)
        assert not close.done()
        release.set()
        await asyncio.gather(task, close)
        assert manager.get_or_create("chat:a").metadata["title"] == "committed"
        with pytest.raises(RuntimeError, match="closed"):
            await state.update_metadata("chat:a", {"title": "late"})

    # Full owner rejects without creating waiters.
    d2 = tmp_path / "full_queue"
    d2.mkdir()
    manager2 = SessionManager(d2)
    state2 = SessionState(manager2._store, capacity=1, workers=1)
    await state2.get("chat:a")
    started2, release2 = threading.Event(), threading.Event()
    original2 = manager2._store.replace_metadata

    def blocked_full(key, metadata, **kwargs):
        started2.set()
        release2.wait(5)
        return original2(key, metadata, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(manager2._store, "replace_metadata", blocked_full)
        accepted = asyncio.create_task(state2.update_metadata("chat:a", {"title": "accepted"}))
        assert await asyncio.to_thread(started2.wait, 2)
        with pytest.raises(SessionOperationQueueFullError, match="queue is full"):
            await state2.update_metadata("chat:b", {"title": "rejected"})
        release2.set()
        await accepted
        assert await state2.read("chat:b") is None
        await state2.aclose()

    # Timing out on aclose() does not cancel internal drain of accepted writes.
    d3 = tmp_path / "close_timeout"
    d3.mkdir()
    manager3 = SessionManager(d3)
    state3 = manager3.state
    await state3.get("chat:a")
    started3, release3 = threading.Event(), threading.Event()
    original3 = manager3._store.replace_metadata

    def blocked_timeout(key, metadata, **kwargs):
        started3.set()
        release3.wait(5)
        return original3(key, metadata, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(manager3._store, "replace_metadata", blocked_timeout)
        accepted3 = asyncio.create_task(state3.update_metadata("chat:a", {"title": "committed"}))
        assert await asyncio.to_thread(started3.wait, 2)
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(state3.aclose(), timeout=0.05)
        with pytest.raises(RuntimeError, match="closed"):
            await state3.update_metadata("chat:b", {"title": "late"})
        release3.set()
        await accepted3
        await state3.aclose()
        assert manager3.get_or_create("chat:a").metadata["title"] == "committed"


async def test_cross_session_concurrency_fork_and_creation_ordering(tmp_path, monkeypatch):
    # Slow session does not block reads on an unrelated session.
    d1 = tmp_path / "slow_session"
    d1.mkdir()
    manager = SessionManager(d1)
    state = SessionState(manager._store, capacity=4, workers=2)
    await state.get("chat:a")
    await state.get("chat:b")
    await state.update_metadata("chat:b", {"title": "ready"})
    started, release = threading.Event(), threading.Event()
    original = manager._store.replace_metadata

    def blocked_a(key, metadata, **kwargs):
        if key == "chat:a":
            started.set()
            release.wait(5)
        return original(key, metadata, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(manager._store, "replace_metadata", blocked_a)
        slow = asyncio.create_task(state.update_metadata("chat:a", {"title": "slow"}))
        assert await asyncio.to_thread(started.wait, 2)
        other = await asyncio.wait_for(state.read("chat:b"), timeout=0.25)
        assert other is not None and other.metadata["title"] == "ready"
        release.set()
        await slow
        await state.aclose()

    # Fork waits for in-flight target op and blocks subsequent target read until complete.
    d2 = tmp_path / "fork_order"
    d2.mkdir()
    state2 = SessionManager(d2).state
    await state2.import_messages("chat:source", [{"role": "user", "content": "kept"}])
    target_started, target_release = threading.Event(), threading.Event()
    fork_started, fork_release = threading.Event(), threading.Event()
    original_load = state2._load

    def paused_source(key, *, history=True):
        if key == "chat:source":
            fork_started.set()
            assert fork_release.wait(5)
        return original_load(key, history=history)

    def target_operation():
        target_started.set()
        assert target_release.wait(5)

    with monkeypatch.context() as mp:
        mp.setattr(state2, "_load", paused_source)
        tasks = [asyncio.create_task(state2._execute("chat:target", target_operation))]
        try:
            assert await asyncio.to_thread(target_started.wait, 2)
            fork = asyncio.create_task(state2.fork("chat:source", "chat:target", 1))
            tasks.append(fork)
            await asyncio.sleep(0)
            read = asyncio.create_task(state2.read("chat:target"))
            tasks.append(read)
            await asyncio.sleep(0)
            assert state2._admitted == 3
            assert not fork_started.is_set()
            target_release.set()
            assert await asyncio.to_thread(fork_started.wait, 2)
            assert not read.done()
            fork_release.set()
            result = await fork
            snapshot = await read
            assert result is not None and snapshot is not None
            assert result.generation == snapshot.generation
            assert snapshot.messages[0]["content"] == "kept"
        finally:
            target_release.set()
            fork_release.set()
            await asyncio.gather(*tasks, return_exceptions=True)
            await state2.aclose()

    # Missing get() completes creation before a queued delete() runs.
    d3 = tmp_path / "get_before_delete"
    d3.mkdir()
    state3 = SessionManager(d3).state
    s3, r3 = threading.Event(), threading.Event()
    original3 = state3._load
    first3 = True

    def paused_read(key, *, history=True):
        nonlocal first3
        if first3:
            first3 = False
            s3.set()
            assert r3.wait(5)
        return original3(key, history=history)

    with monkeypatch.context() as mp:
        mp.setattr(state3, "_load", paused_read)
        get_task = asyncio.create_task(state3.get("chat:new"))
        tasks3 = [get_task]
        try:
            assert await asyncio.to_thread(s3.wait, 2)
            del_task = asyncio.create_task(state3.delete("chat:new"))
            tasks3.append(del_task)
            await asyncio.sleep(0)
            assert not del_task.done()
            r3.set()
            assert (await get_task).persisted
            assert await del_task
            assert await state3.read("chat:new") is None
        finally:
            r3.set()
            await asyncio.gather(*tasks3, return_exceptions=True)
            await state3.aclose()


async def test_snapshot_consistency_during_writes_and_catalog_queries(tmp_path, monkeypatch):
    # Display metadata reads committed snapshot while a write is blocked in progress.
    d1 = tmp_path / "display_meta"
    d1.mkdir()
    manager = SessionManager(d1)
    state = manager.state
    await state.get("websocket:busy")
    await state.update_metadata("websocket:busy", {"title": "committed"})
    started, release = threading.Event(), threading.Event()
    original = manager._store.replace_metadata

    def blocked(key, metadata, **kwargs):
        started.set()
        assert release.wait(5)
        return original(key, metadata, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(manager._store, "replace_metadata", blocked)
        write = asyncio.create_task(state.update_metadata("websocket:busy", {"title": "next"}))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            rows = await asyncio.wait_for(state.list_metadata(), timeout=0.5)
            assert rows[0]["metadata"]["title"] == "committed"
            rows[0]["metadata"]["title"] = "local edit"
        finally:
            release.set()
            await write
    assert (await state.list_metadata())[0]["metadata"]["title"] == "next"
    await state.aclose()

    # WebUI catalog query reads display rows and handle metadata from a consistent snapshot.
    d2 = tmp_path / "webui_catalog"
    d2.mkdir()
    manager2 = SessionManager(d2)
    store2, state2 = manager2._store, manager2.state
    key = "websocket:editing"
    before_headers, writer_done = threading.Event(), threading.Event()
    list_headers = store2.list_handle_metadata

    def paused_headers():
        before_headers.set()
        assert writer_done.wait(5)
        return list_headers()

    def title_and_name(rows, headers):
        return rows[0]["title"], next(h["metadata"]["session_handle"] for h in headers if h["key"] == key)

    try:
        await state2.import_messages(key, [], metadata={"title": "Before", "session_handle": "luma"})
        with monkeypatch.context() as mp:
            mp.setattr(store2, "list_handle_metadata", paused_headers)
            read = asyncio.create_task(state2.query_webui_catalog(title_and_name, key_patterns=("websocket:*",)))
            try:
                assert await asyncio.to_thread(before_headers.wait, 5)
                assert await asyncio.to_thread(store2.update_metadata, key, {"title": "After", "session_handle": "sora"})
            finally:
                writer_done.set()
                first_snapshot = await read
        assert first_snapshot == ("Before", "luma")
        assert await state2.query_webui_catalog(title_and_name, key_patterns=("websocket:*",)) == ("After", "sora")
    finally:
        await state2.aclose()


async def test_header_metadata_peek_isolation_and_lock_separation(tmp_path, monkeypatch):
    import nanobot.session.state as owner
    from nanobot.session.manager import Session

    # Cached header preserves policy/offsets without history and isolates nested metadata.
    d1 = tmp_path / "cached_header"
    d1.mkdir()
    state = SessionManager(d1).state
    try:
        await state.import_messages(
            "chat:header",
            [{"role": "user", "content": "input"}, {"role": "assistant", "content": "answer"}],
        )
        draft = await state.get("chat:header")
        draft.last_archived = 1
        draft.metadata["nested"] = {"value": "committed"}
        await state.prepare_input(draft)
        header = state.peek_header("chat:header")
        assert header is not None
        assert header.messages == []
        assert header.last_archived == 1
        assert header.generation == draft.generation
        assert header.policy == draft.policy
        header.metadata["nested"]["value"] = "local edit"
        assert state.peek_metadata("chat:header")["nested"]["value"] == "committed"
        assert len(peek_session(state, "chat:header").messages) == 2
    finally:
        await state.aclose()

    # Metadata peek and get_header do not expose history or shared mutable metadata.
    d2 = tmp_path / "header_isolation"
    d2.mkdir()
    state2 = SessionManager(d2).state
    try:
        assert state2.peek_metadata("chat:missing") is None
        empty = await state2.get_header("chat:empty")
        assert empty.messages == [] and empty.persisted
        assert state2.peek_metadata(empty.key) == {}
        assert empty._baseline is None
        await state2.import_messages("chat:history", [{"role": "user", "content": "retained"}])
        await state2.update_metadata("chat:history", {"custom": {"values": ["saved"]}})
        await state2.commit_summary(await state2.get("chat:history"), "Saved context", archive_end=1)
        header2 = await state2.get_header("chat:history")
        assert header2.messages == [] and header2._baseline is None
        assert header2.last_archived > 0
        header2.metadata["custom"]["values"].append("header edit")
        metadata = state2.peek_metadata("chat:history")
        metadata["custom"]["values"].append("peek edit")
        loaded = await state2.get("chat:history")
        assert loaded.generation == header2.generation
        assert loaded.last_archived == header2.last_archived
        assert loaded.messages[0]["content"] == "retained"
        assert loaded.metadata["custom"]["values"] == ["saved"]
        await state2.register_transient("chat:private")
        assert state2.peek_metadata("chat:private") == {}
        await state2.update_metadata("chat:private", {"custom": {"values": ["private"]}})
        private = state2.peek_metadata("chat:private")
        private["custom"]["values"].append("peek edit")
        assert state2.peek_metadata("chat:private")["custom"]["values"] == ["private"]
    finally:
        await state2.aclose()

    # History deepcopy during peek() does not block peek_metadata().
    d3 = tmp_path / "lock_separation"
    d3.mkdir()
    state3 = SessionManager(d3).state
    await state3.import_messages("chat:child", [{"role": "user", "content": "history"}])
    await state3.update_metadata("chat:child", {"title": "committed"})
    started, release = threading.Event(), threading.Event()
    deepcopy = owner.deepcopy

    def paused_copy(value):
        if isinstance(value, Session):
            started.set()
            assert release.wait(5)
        return deepcopy(value)

    with monkeypatch.context() as mp:
        mp.setattr(owner, "deepcopy", paused_copy)
        history = asyncio.create_task(asyncio.to_thread(peek_session, state3, "chat:child"))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            assert state3.peek_metadata("chat:child")["title"] == "committed"
            assert not history.done()
        finally:
            release.set()
            await history
            await state3.aclose()
