from __future__ import annotations

import os
import shutil
import subprocess
import uuid
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from agent.session_helpers import peek_session

from nanobot.config.loader import load_config
from nanobot.providers.base import ProviderConversationState
from nanobot.providers.model_options import ModelOptions
from nanobot.session import snapshot_capacity as sizing
from nanobot.session.manager import Session, SessionManager
from nanobot.session.model_selection import SessionModelPreset
from nanobot.session.sqlite_store import SessionConflictError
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
    assert sum(isinstance(v, dict) and "role" in v for v in encode_calls) == len(messages)
    assert manager.list_sessions()[0]["preview"] == "first user prompt"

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


def _clamped_session(count: int, last_consolidated: object) -> Session:
    msgs = [{"role": "user", "content": f"msg{i}"} for i in range(count)]
    return Session(key="chan:chat", messages=msgs, last_consolidated=last_consolidated)


def test_out_of_range_offset_is_reset():
    assert _clamped_session(10, 999).last_consolidated == 0
    assert _clamped_session(3, -5).last_consolidated == 0


def test_non_integer_offset_is_reset():
    for offset in ("999", None, 0.5, True):
        assert _clamped_session(3, offset).last_consolidated == 0


def test_valid_offset_is_preserved():
    session = _clamped_session(10, 4)
    assert session.last_consolidated == 4
    assert session.last_archived == 4
    assert session.get_history() == [
        {"role": "user", "content": f"msg{i}"} for i in range(4, 10)
    ]


def test_session_post_init_coerces_null_metadata():
    session = Session(key="chan:chat", metadata=None)  # type: ignore[arg-type]
    assert session.metadata == {}


@pytest.mark.parametrize(("physical", "limit", "expected"), [
    (37 * (1 << 30) // 10, [], 44),
    (16 << 30, [512 << 20], 6),
    (32 << 30, [], 128),
    (None, [64 << 20], 1),
    (None, [], 128),
])
def test_snapshot_capacity_uses_effective_memory(monkeypatch, physical, limit, expected):
    monkeypatch.setattr(sizing, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(sizing, "_physical_memory", lambda: physical)
    monkeypatch.setattr(sizing, "_cgroup_limits", lambda _: iter(limit))
    assert sizing.snapshot_capacity.__wrapped__() == expected


@pytest.mark.parametrize("v2", [True, False])
def test_parent_cgroup_constrains_unlimited_child(tmp_path, v2):
    point = tmp_path / "mount point"
    leaf = point / "worker"
    leaf.mkdir(parents=True)
    filename = "memory.max" if v2 else "memory.limit_in_bytes"
    unlimited = "max" if v2 else str((1 << 63) - 4096)
    (leaf / filename).write_text(unlimited)
    (point / filename).write_text(str(512 << 20))
    membership = "0::" if v2 else "4:memory:"
    fs = "cgroup2 cgroup rw" if v2 else "cgroup cgroup rw,memory"
    mountpoint = point.as_posix().replace(" ", r"\040")
    (tmp_path / "cgroup").write_text(f"{membership}/tenant/worker\n")
    (tmp_path / "mountinfo").write_text(f"30 26 0:27 /tenant {mountpoint} rw - {fs}\n")
    assert min(sizing._cgroup_limits(tmp_path)) == 512 << 20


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


def test_session_storage_isolation_and_config_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "outside" / "workspace"
    manager = SessionManager(workspace=workspace)
    session = manager.get_or_create("telegram:1")
    session.add_message("user", "hello")
    manager.save(session)

    assert not (workspace / "sessions").exists()
    marker = manager.sessions_dir / ".workspace"
    assert marker.read_text(encoding="utf-8").strip() == str(workspace.resolve())
    workspace_id = (workspace / ".nanobot" / "workspace-id").read_text(encoding="utf-8").strip()
    assert manager.sessions_dir.name == workspace_id
    assert manager.sessions_dir.parent.name == "sessions"
    reloaded = SessionManager(workspace=workspace).get_or_create("telegram:1")
    assert reloaded.messages[-1]["content"] == "hello"

    secret_ws = tmp_path / "secret" / "workspace"
    secret = f"session-secret-{uuid.uuid4()}"
    secret_mgr = SessionManager(workspace=secret_ws)
    secret_session = secret_mgr.get_or_create("telegram:secret")
    secret_session.add_message("user", secret)
    secret_mgr.save(secret_session)
    id_marker = secret_ws / ".nanobot" / "workspace-id"
    assert id_marker.read_text(encoding="utf-8").strip() == secret_mgr.sessions_dir.name
    assert secret not in id_marker.read_text(encoding="utf-8")
    assert not any(
        secret in path.read_text(encoding="utf-8")
        for path in secret_ws.rglob("*")
        if path.is_file()
    )

    workspace_a = tmp_path / "iso" / "ws_a"
    workspace_b = tmp_path / "iso" / "ws_b"
    manager_a = SessionManager(workspace=workspace_a)
    session_a = manager_a.get_or_create("telegram:1")
    session_a.add_message("user", "secret-for-a")
    manager_a.save(session_a)
    assert manager_a.sessions_dir != SessionManager(workspace=workspace_b).sessions_dir
    assert SessionManager(workspace=workspace_b).get_or_create("telegram:1").messages == []

    custom_dir = tmp_path / "custom_root"
    custom_instance = custom_dir / "instance-b"
    custom_config = custom_instance / "config.json"
    default_home = custom_dir / "read-only-home"
    default_home.mkdir(parents=True)
    default_home.chmod(0o500)
    with monkeypatch.context() as mp:
        mp.setenv("HOME", str(default_home))
        config = load_config(custom_config)
        data_dir = config.runtime_data_dir
        assert data_dir == custom_instance
        custom_mgr = SessionManager(
            workspace=custom_dir / "workspace-b",
            sessions_root=data_dir / "sessions",
        )
        custom_session = custom_mgr.get_or_create("telegram:custom")
        custom_session.add_message("user", "custom-instance")
        custom_mgr.save(custom_session)
        assert custom_mgr.sessions_dir.parent == custom_instance / "sessions"
        assert (custom_mgr.sessions_dir / "sessions.sqlite3").exists()
        assert not (default_home / ".nanobot" / "sessions").exists()

    bad_ws = tmp_path / "fail_closed" / "workspace"
    with pytest.raises(RuntimeError, match="must be outside the agent workspace"):
        SessionManager(workspace=bad_ws, sessions_root=bad_ws / "sessions")


def test_workspace_lifecycle_move_cleanup_and_copy(tmp_path: Path) -> None:
    move_root = tmp_path / "move"
    original = move_root / "project-old"
    manager = SessionManager(workspace=original)
    session = manager.get_or_create("telegram:1")
    session.add_message("user", "survives-move")
    manager.save(session)

    moved = move_root / "project-new"
    original.rename(moved)
    reloaded = SessionManager(workspace=moved)
    assert reloaded.sessions_dir == manager.sessions_dir
    assert reloaded.get_or_create("telegram:1").messages[-1]["content"] == "survives-move"
    assert (reloaded.sessions_dir / ".workspace").read_text(encoding="utf-8").strip() == str(
        moved.resolve()
    )

    cleanup_ws = tmp_path / "cleanup" / "project"
    cleanup_mgr = SessionManager(workspace=cleanup_ws)
    cleanup_session = cleanup_mgr.get_or_create("telegram:1")
    cleanup_session.add_message("user", "survives-cleanup")
    cleanup_mgr.save(cleanup_session)
    shutil.rmtree(cleanup_ws / ".nanobot")
    recovered = SessionManager(workspace=cleanup_ws)
    assert recovered.sessions_dir == cleanup_mgr.sessions_dir
    assert recovered.get_or_create("telegram:1").messages[-1]["content"] == "survives-cleanup"
    assert (cleanup_ws / ".nanobot" / "workspace-id").read_text(encoding="utf-8").strip() == (
        cleanup_mgr.sessions_dir.name
    )

    copy_root = tmp_path / "copy"
    src_ws = copy_root / "project-a"
    src_ws.mkdir(parents=True)
    src_mgr = SessionManager(workspace=src_ws)
    src_session = src_mgr.get_or_create("telegram:1")
    src_session.add_message("user", "secret-for-a")
    src_mgr.save(src_session)

    copied = copy_root / "project-b"
    shutil.copytree(src_ws, copied)
    copied_manager = SessionManager(workspace=copied)
    assert copied_manager.sessions_dir != src_mgr.sessions_dir
    assert copied_manager.get_or_create("telegram:1").messages == []
    assert (copied / ".nanobot" / "workspace-id").read_text(encoding="utf-8") != (
        src_ws / ".nanobot" / "workspace-id"
    ).read_text(encoding="utf-8")


def test_equivalent_workspace_paths_share_one_store(tmp_path: Path) -> None:
    real_workspace = tmp_path / "real_ws"
    real_workspace.mkdir()
    link_workspace = tmp_path / "link_ws"
    if os.name == "nt":
        completed = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link_workspace), str(real_workspace)],
            capture_output=True,
            text=True,
            check=False,
        )
        if completed.returncode != 0:
            pytest.skip(completed.stderr.strip() or completed.stdout.strip())
    else:
        try:
            link_workspace.symlink_to(real_workspace, target_is_directory=True)
        except OSError as exc:
            pytest.skip(f"directory symlink unavailable: {exc}")

    manager = SessionManager(workspace=real_workspace)
    session = manager.get_or_create("telegram:1")
    session.add_message("user", "via-real")
    manager.save(session)

    via_link = SessionManager(workspace=link_workspace).get_or_create("telegram:1")
    assert via_link.messages[-1]["content"] == "via-real"
