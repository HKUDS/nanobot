from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

import nanobot.webui.session_list_index as session_list_index
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.providers.base import ProviderConversationState
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.automation_turns import AUTOMATION_HISTORY_META, CRON_HISTORY_META
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.session.manager import SessionManager
from nanobot.session.model_selection import SESSION_LOCAL_PRESET_KEY, SessionModelPreset
from nanobot.session.recovery import RECOVERY_METADATA_KEY
from nanobot.session.types import SESSION_TYPE_KEY, SessionType
from nanobot.webui import session_identity
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.metadata import WEBUI_PRESET_DRAFT_KEY
from nanobot.webui.session_identity import (
    WEBUI_SESSION_STORAGE_PREFIX,
    session_catalog_key_patterns,
)
from nanobot.webui.sidebar_state import webui_sidebar_state_path


def list_webui_sessions(manager: SessionManager) -> list[dict]:
    return session_list_index.list_webui_sessions(manager)


@asynccontextmanager
async def _open_session_list_api(base_dir: Path, monkeypatch):
    base_dir.mkdir(parents=True, exist_ok=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: base_dir / "data")
        manager = SessionManager(base_dir / "workspace")
        gateway = build_gateway_services(
            config=WebSocketConfig(), bus=MessageBus(), session_manager=manager,
            static_dist_path=None, workspace_path=base_dir / "workspace",
            default_restrict_to_workspace=True, runtime_model_name=lambda: "test-model",
            runtime_surface="gateway", runtime_capabilities_overrides=None,
        )
        token = gateway.tokens.issue_api_token(60)
        connection = SimpleNamespace(remote_address=("127.0.0.1", 12345))
        headers = Headers({"Authorization": f"Bearer {token}"})

        def prohibit_wide_read(*args, **kwargs):
            pytest.fail("/api/sessions must not read the generic session metadata catalog")

        async def get(query=""):
            with monkeypatch.context() as patch:
                patch.setattr(manager._store, "list_metadata", prohibit_wide_read)
                return await gateway.http.dispatch(connection, Request("/api/sessions" + query, headers))

        try:
            yield manager, get
        finally:
            await manager.state.aclose()


def test_webui_session_list_cache_projection_and_exact_metadata_keys(tmp_path: Path, monkeypatch) -> None:
    cached_dir = tmp_path / "cached"
    cached_dir.mkdir()
    manager = SessionManager(cached_dir)
    session = manager.get_or_create("websocket:indexed")
    session.metadata.update(SessionModelPreset("fast").metadata_update())
    session.add_message("user", "indexed preview")
    manager.save(session)
    assert list_webui_sessions(manager)[0]["preview"] == "indexed preview"

    def fail_load(*args, **kwargs):
        raise AssertionError("sidebar must not load conversation history or rewrite unchanged cache")

    with monkeypatch.context() as mp:
        mp.setattr(manager._store, "load", fail_load)
        mp.setattr(manager, "read_session_metadata", fail_load)
        rows = list_webui_sessions(manager)
    assert rows[0]["key"] == "websocket:indexed"
    assert rows[0]["preview"] == "indexed preview"
    assert rows[0]["model_preset"] == "fast"

    projected_dir = tmp_path / "projected"
    projected_dir.mkdir()
    projected_manager = SessionManager(projected_dir)
    key = "websocket:projected"
    public_fields = {WORKSPACE_SCOPE_METADATA_KEY: None, **SessionModelPreset("fast").metadata_update()}
    channel_key = "telegram:projected"
    for session_key in (key, channel_key, "cli:foreign"):
        item = projected_manager.get_or_create(session_key)
        item.metadata.update(public_fields, extension_state="x" * 65_536)
        projected_manager.save(item)

    # A complete metadata blob cannot cross SQLite's result boundary. This
    # catches selecting it then trimming in Python, without timing queries or
    # coupling the test to a specific query plan or index name.
    store = projected_manager._store
    patterns = session_catalog_key_patterns()
    with store.transaction(write=False) as db:
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16_384)
        rows = store.list_webui_metadata(key_patterns=patterns)
        assert {row["key"] for row in rows} == {key, channel_key}
        assert all(row["metadata"] == public_fields for row in rows)
        selected, = store.list_webui_metadata(key_patterns=patterns, keys=[channel_key, "cli:foreign"])
        assert selected["key"] == channel_key
        assert [k for k, _ in store.list_webui_key_types(WEBUI_SESSION_STORAGE_PREFIX)] == [key]
        assert {h["key"] for h in store.list_handle_metadata()} == {key, channel_key, "cli:foreign"}

    exact_dir = tmp_path / "exact_keys"
    exact_dir.mkdir()
    exact_manager = SessionManager(exact_dir)
    exact_store = exact_manager._store
    ext_session = exact_manager.get_or_create("websocket:extension")
    ext_session.metadata = {
        SESSION_LOCAL_PRESET_KEY + "\0extension": {"base_preset": "not-a-preset", "overrides": {}},
        SESSION_TYPE_KEY + "\0extension": "custom-extension",
        "session_handle\0extension": "other",
        "session_handle": "luma",
    }
    exact_manager.save(ext_session)

    row, = session_list_index.list_webui_sessions(exact_manager, exact_store.list_webui_metadata(key_patterns=patterns))
    assert row["model_preset"] is None
    assert exact_store.list_webui_key_types(WEBUI_SESSION_STORAGE_PREFIX) == [
        (ext_session.key, {SESSION_TYPE_KEY: "conversation"}),
    ]
    header, = exact_store.list_handle_metadata()
    assert header["metadata"] == {"session_handle": "luma", SESSION_TYPE_KEY: "conversation"}

    exact_manager.update_session_metadata(ext_session.key, SessionModelPreset("real").metadata_update())
    row, = session_list_index.list_webui_sessions(
        exact_manager, exact_store.list_webui_metadata(key_patterns=patterns, keys=[ext_session.key]),
    )
    assert row["model_preset"] == "real"


def test_webui_session_list_metadata_fields_mutations_and_validation(tmp_path: Path) -> None:
    rename_dir = tmp_path / "rename"
    rename_dir.mkdir()
    manager = SessionManager(rename_dir)
    renamed = manager.get_or_create("websocket:renamed-preset")
    renamed.metadata.update(SessionModelPreset("openai").metadata_update())
    renamed.add_message("user", "hello")
    manager.save(renamed)
    assert list_webui_sessions(manager)[0]["model_preset"] == "openai"
    assert manager.rename_model_preset("openai", "Codex") == 1
    assert list_webui_sessions(manager)[0]["model_preset"] == "Codex"

    recovery_dir = tmp_path / "recovery"
    recovery_dir.mkdir()
    recovery_manager = SessionManager(recovery_dir)
    pending = recovery_manager.get_or_create("websocket:needs-attention")
    pending.add_message("user", "the interrupted task")
    pending.metadata[RECOVERY_METADATA_KEY] = {
        "status": "awaiting_user",
        "recovery_id": "recovery-123",
        "reason": "uncertain_tool_state",
        "attempts": 1,
        "checkpoint": {"tool_args": "secret"},
    }
    recovery_manager.save(pending)
    assert list_webui_sessions(recovery_manager)[0]["recovery_state"] == {
        "status": "awaiting_user",
        "recovery_id": "recovery-123",
        "reason": "uncertain_tool_state",
        "attempts": 1,
    }

    scope_dir = tmp_path / "scope"
    scope_dir.mkdir()
    scope_manager = SessionManager(scope_dir)
    project = scope_dir / "project"
    project.mkdir()
    scoped = scope_manager.get_or_create("websocket:scoped")
    scoped.metadata[WORKSPACE_SCOPE_METADATA_KEY] = {
        "project_path": str(project),
        "access_mode": "full",
        "future_extension": "x" * 5000,
    }
    scope_manager.save(scoped)
    explicit_null = scope_manager.get_or_create("websocket:null")
    explicit_null.metadata[WORKSPACE_SCOPE_METADATA_KEY] = None
    scope_manager.save(explicit_null)
    scope_manager.save(scope_manager.get_or_create("websocket:missing"))

    rows = {row["key"]: row for row in list_webui_sessions(scope_manager)}
    assert session_list_index.indexed_workspace_scope(rows["websocket:scoped"]) == (
        True,
        {"project_path": str(project), "access_mode": "full"},
    )
    assert session_list_index.indexed_workspace_scope(rows["websocket:null"]) == (True, None)
    assert session_list_index.indexed_workspace_scope(rows["websocket:missing"]) == (False, None)

    scoped.metadata[WORKSPACE_SCOPE_METADATA_KEY]["access_mode"] = "restricted"
    scope_manager.save(scoped)
    refreshed = {row["key"]: row for row in list_webui_sessions(scope_manager)}
    assert session_list_index.indexed_workspace_scope(refreshed["websocket:scoped"])[1] == {
        "project_path": str(project),
        "access_mode": "restricted",
    }

    invalid_dir = tmp_path / "invalid_preset"
    invalid_dir.mkdir()
    invalid_manager = SessionManager(invalid_dir)
    bad = invalid_manager.get_or_create("websocket:custom-metadata")
    bad.metadata["model_preset"] = 7
    bad.metadata[SESSION_LOCAL_PRESET_KEY] = {"base_preset": {"invalid": True}}
    bad.add_message("user", "custom metadata")
    invalid_manager.save(bad)
    with pytest.raises(ValueError, match="session model preset must be a non-empty string"):
        list_webui_sessions(invalid_manager)
    assert invalid_manager.get_or_create(bad.key).metadata["model_preset"] == 7

    mutation_dir = tmp_path / "mutations"
    mutation_dir.mkdir()
    mutation_manager = SessionManager(mutation_dir)
    first = mutation_manager.get_or_create("websocket:first")
    first.add_message("user", "first")
    mutation_manager.save(first)
    second = mutation_manager.get_or_create("websocket:second")
    second.add_message("user", "second before")
    mutation_manager.save(second)
    assert {row["preview"] for row in list_webui_sessions(mutation_manager)} == {"first", "second before"}

    second.messages.clear()
    second.add_message("user", "second after")
    mutation_manager.save(second)
    assert {row["preview"] for row in list_webui_sessions(mutation_manager)} == {"first", "second after"}

    assert mutation_manager._store.delete("websocket:first") is True
    assert [row["key"] for row in list_webui_sessions(mutation_manager)] == ["websocket:second"]
    assert mutation_manager._store.delete("websocket:second") is True
    assert list_webui_sessions(mutation_manager) == []


def test_webui_session_list_preview_filtering_sorting_and_fallback_times(tmp_path: Path) -> None:
    provider_dir = tmp_path / "provider_state"
    provider_dir.mkdir()
    provider_manager = SessionManager(provider_dir)
    with_state = provider_manager.get_or_create("websocket:private-state")
    with_state.provider_state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="test-model",
        version=1,
        payload={"items": [{"encrypted_content": "x" * 200}]},
    )
    with_state.add_message("user", "visible preview")
    provider_manager.save(with_state)
    assert list_webui_sessions(provider_manager)[0]["preview"] == "visible preview"

    for name, user_text, user_meta, assistant_text in (
        (
            "cron",
            "Scheduled cron job triggered: 30s-test\n\nInternal reminder prompt",
            {CRON_HISTORY_META: True},
            "提醒已经到期。",
        ),
        (
            "trigger",
            "Local trigger received: PR review",
            {AUTOMATION_HISTORY_META: {"kind": "local_trigger", "trigger_id": "trg_123"}},
            "PR #4502 已经开始 review。",
        ),
        (
            "hidden",
            "internal subagent result",
            {HIDDEN_HISTORY_META: {"kind": "subagent_result", "subagent_task_id": "sub-1"}},
            "subagent summary",
        ),
    ):
        case_dir = tmp_path / f"internal_{name}"
        case_dir.mkdir()
        case_manager = SessionManager(case_dir)
        session = case_manager.get_or_create(f"websocket:{name}-preview")
        session.add_message("user", user_text, **user_meta)
        session.add_message("assistant", assistant_text)
        case_manager.save(session)
        assert list_webui_sessions(case_manager)[0]["preview"] == assistant_text, name

    sort_dir = tmp_path / "sorting"
    sort_dir.mkdir()
    sort_manager = SessionManager(sort_dir)
    old = sort_manager.get_or_create("websocket:old")
    old.created_at = datetime(2026, 6, 1, 10, 0, 0)
    old.add_message("user", "old first visible activity")
    old.messages[-1]["timestamp"] = "2026-06-01T10:00:00"
    old.add_message("assistant", "automation result")
    old.messages[-1]["timestamp"] = "2026-06-05T10:00:00"
    old.updated_at = datetime(2026, 6, 30, 17, 40, 0)
    sort_manager.save(old)

    newer = sort_manager.get_or_create("websocket:newer")
    newer.created_at = datetime(2026, 6, 4, 10, 0, 0)
    newer.add_message("user", "newer real activity")
    newer.messages[-1]["timestamp"] = "2026-06-04T10:00:00"
    newer.updated_at = datetime(2026, 6, 4, 10, 0, 0)
    sort_manager.save(newer)

    rows = list_webui_sessions(sort_manager)
    assert [row["key"] for row in rows] == ["websocket:old", "websocket:newer"]
    assert rows[0]["updated_at"] == "2026-06-05T10:00:00"

    fallback_manager = SessionManager(tmp_path / "fallback_time")
    key = "websocket:missing-time"
    session = fallback_manager.get_or_create(key)
    session.messages = [{"role": "user", "content": "hello"}]
    fallback_manager.save(session)
    for items in (list_webui_sessions(fallback_manager), fallback_manager.list_sessions()):
        assert len(items) == 1, key
        assert items[0]["key"] == key
        assert items[0]["created_at"] is not None
        assert items[0]["updated_at"] is not None
        datetime.fromisoformat(items[0]["created_at"])
        datetime.fromisoformat(items[0]["updated_at"])


def test_webui_session_list_concurrency_and_snapshot_isolation(tmp_path: Path, monkeypatch) -> None:
    race_dir = tmp_path / "race"
    race_dir.mkdir()
    race_manager = SessionManager(race_dir)
    key = "websocket:scope-race"
    session = race_manager.get_or_create(key)
    session.metadata[WORKSPACE_SCOPE_METADATA_KEY] = {"project_path": str(race_dir), "access_mode": "full"}
    race_manager.save(session)
    original = race_manager.list_session_metadata

    def racing_read():
        snapshot = original()
        race_manager.update_session_metadata(key, {WORKSPACE_SCOPE_METADATA_KEY: {
            "project_path": str(race_dir), "access_mode": "restricted",
        }})
        return snapshot

    with monkeypatch.context() as mp:
        mp.setattr(race_manager, "list_session_metadata", racing_read)
        first = list_webui_sessions(race_manager)[0]
        second = list_webui_sessions(race_manager)[0]
    assert session_list_index.indexed_workspace_scope(first)[1]["access_mode"] == "full"
    assert session_list_index.indexed_workspace_scope(second)[1]["access_mode"] == "restricted"

    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    snapshot_manager = SessionManager(snapshot_dir)
    concurrent = snapshot_manager.get_or_create("websocket:concurrent")
    concurrent.add_message("user", "before")
    snapshot_manager.save(concurrent)
    concurrent.messages[0]["content"] = "after"
    with ThreadPoolExecutor(max_workers=1) as executor:
        def write() -> None:
            snapshot_manager.save(concurrent)
            rows = executor.submit(list_webui_sessions, snapshot_manager).result(timeout=3)
            assert rows[0]["preview"] == "before"

        snapshot_manager._store.run_write(write)
        assert list_webui_sessions(snapshot_manager)[0]["preview"] == "after"


def test_sidebar_uses_durable_display_summary_and_filters_private_sessions(history):
    sessions = history.sessions
    sessions.types.register(SessionType("internal", needs_handle=False, public_history=False))
    for key in ("websocket:visible", "websocket:private"):
        history.append(key, {"event": "user", "text": "  display\n preview  ", "created_at_ms": 1760000001000})
        history.append(key, {"event": "message", "text": "answer", "created_at_ms": 1760000002000})
    private = sessions.get_or_create("websocket:private")
    private.metadata[SESSION_TYPE_KEY] = "internal"
    sessions.save(private)
    rows = list_webui_sessions(sessions)
    assert [row["key"] for row in rows] == ["websocket:visible"]
    assert rows[0]["preview"] == "display preview"
    assert datetime.fromisoformat(rows[0]["updated_at"]).timestamp() == 1760000002
    history.append("websocket:visible", {"event": "turn_end", "created_at_ms": 1760000003000})
    assert datetime.fromisoformat(list_webui_sessions(sessions)[0]["updated_at"]).timestamp() == 1760000003
    sessions._store.delete("websocket:visible")
    assert list_webui_sessions(sessions) == []


async def test_api_session_list_activity_and_concurrent_handle_allocation(tmp_path: Path, monkeypatch):
    async with _open_session_list_api(tmp_path / "activity", monkeypatch) as (manager, get):
        timestamp = "2026-03-04T12:34:56+00:00"
        await manager.state.import_messages("websocket:talked", [
            {"role": "user", "content": "A message", "timestamp": timestamp},
        ])
        for key in ("websocket:talked", "websocket:empty"):
            await manager.state.get(key)
            await manager.state.update_metadata(key, {"title": "New title"})

        session_catalog_key_patterns.cache_clear()
        session_identity._channel_titles.cache_clear()
        loop_thread = threading.get_ident()
        scan_threads: list[int] = []
        discover = session_identity.discover_plugins

        def track_discovery():
            scan_threads.append(threading.get_ident())
            return discover()

        monkeypatch.setattr(session_identity, "discover_plugins", track_discovery)
        response = await get()
        assert scan_threads and loop_thread not in scan_threads
        assert response.status_code == 200
        rows_by_key = {row["key"]: row for row in json.loads(response.body)["sessions"]}
        assert set(rows_by_key) == {"websocket:talked", "websocket:empty"}
        assert all("conversation_activity_ms" not in row for row in rows_by_key.values())
        activity = {
            row["key"]: session_list_index.conversation_activity_ms(row) or None
            for row in manager.list_session_metadata()
        }
        assert activity == {
            "websocket:talked": int(datetime.fromisoformat(timestamp).timestamp() * 1000),
            "websocket:empty": None,
        }

    async with _open_session_list_api(tmp_path / "handles", monkeypatch) as (manager, get):
        state = manager.state
        key = "websocket:busy"
        await state.get(key)
        await state.update_metadata(key, {"title": "committed"})
        started, release = threading.Event(), threading.Event()
        original = manager._store.replace_metadata

        def blocked(session_key, metadata, **kwargs):
            started.set()
            assert release.wait(5)
            return original(session_key, metadata, **kwargs)

        first = await get()
        assert first.status_code == 200
        first_row, = json.loads(first.body)["sessions"]
        persisted = await state.read_metadata(key)
        assert first_row["handle"]["name"] == persisted["metadata"]["session_handle"]
        with monkeypatch.context() as mp:
            mp.setattr(manager._store, "replace_metadata", blocked)
            write = asyncio.create_task(state.update_metadata(key, {"title": "next"}))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                response = await asyncio.wait_for(get("?archived=false"), 0.5)
                assert response.status_code == 200
                row, = json.loads(response.body)["sessions"]
                assert row["title"] == "committed"
                assert row["handle"] == first_row["handle"]
            finally:
                release.set()
                await write


async def test_api_archive_filtering_and_invisible_handle_repair(tmp_path: Path, monkeypatch):
    async with _open_session_list_api(tmp_path / "archive_filter", monkeypatch) as (manager, get):
        active, archived = "websocket:active", "websocket:archived"
        for key in (active, archived):
            await manager.state.import_messages(key, [{"role": "user", "content": key}])
            # A legacy import can reuse a name across the two partitions.
            await manager.state.update_metadata(key, {"session_handle": "luma" if key == active else "@LUMA"})
        legacy = webui_sidebar_state_path()
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_text(json.dumps({"archived_keys": [archived]}), encoding="utf-8")
        handles = {}
        for value, key in ((False, active), (True, archived)):
            result = await get("?archived=" + str(value).lower())
            assert result.status_code == 200
            row, = json.loads(result.body)["sessions"]
            assert row["key"] == key and row["archived"] is value
            handles[key] = row["handle"]
        assert handles[active]["name"] == "luma"
        assert handles[archived]["name"] != "luma"
        rows = json.loads((await get()).body)["sessions"]
        assert {r["key"]: r["handle"] for r in rows} == handles
        assert {r["key"]: r["archived"] for r in rows} == {active: False, archived: True}
        for query in ("?archived=yes", "?archived=", "?archived=true&archived=false"):
            assert (await get(query)).status_code == 400, query

    for label, query, expected in (
        ("all", "", {"websocket:active", "websocket:archived"}),
        ("active", "?archived=false", {"websocket:active"}),
        ("archive", "?archived=true", {"websocket:archived"}),
    ):
        async with _open_session_list_api(tmp_path / f"repair_{label}", monkeypatch) as (manager, get):
            state = manager.state
            private, other = "websocket:private", "cli:other"
            active, archived = "websocket:active", "websocket:archived"
            manager.types.register(SessionType("private", needs_handle=True, public_history=False))
            # The first two (older) sessions own these names, but neither is visible.
            for key, metadata in (
                (private, {SESSION_TYPE_KEY: "private", "session_handle": "luma"}),
                (other, {"session_handle": "sora"}),
                (active, {"session_handle": "@LUMA"}),
                (archived, {"session_handle": "@SORA"}),
            ):
                await state.import_messages(key, [], metadata=metadata)
            await state.set_archived([archived], True)

            response = await get(query)
            assert response.status_code == 200, label
            rows = {row["key"]: row for row in json.loads(response.body)["sessions"]}
            assert rows.keys() == expected, label
            names = {}
            for key in (private, other, active, archived):
                names[key] = (await state.read_metadata(key))["metadata"]["session_handle"]
            assert names[private] == "luma" and names[other] == "sora", label
            assert len({name.removeprefix("@").casefold() for name in names.values()}) == 4, label
            for key, row in rows.items():
                assert row["handle"]["name"] == names[key], label


async def test_catalog_refreshes_membership_and_workbench_reads_only_keys(tmp_path: Path, monkeypatch):
    async with _open_session_list_api(tmp_path / "membership", monkeypatch) as (manager, get):
        state = manager.state
        chat, draft, private = "websocket:chat", "websocket:draft", "websocket:private"
        for key, metadata in (
            (chat, {"title": "Original"}),
            (draft, {WEBUI_PRESET_DRAFT_KEY: True}),
            (private, {SESSION_TYPE_KEY: "extension", "title": "Now visible"}),
            ("websocket:null-type", {SESSION_TYPE_KEY: None}),  # Unlike a missing type, this is private.
            ("websocket:unknown-type", {SESSION_TYPE_KEY: "conversation\0private"}),
            ("WebSocket:case-sensitive", {}),
        ):
            await state.import_messages(key, [], metadata=metadata)

        async def list_titles(query):
            response = await get(query)
            assert response.status_code == 200
            return {row["key"]: row["title"] for row in json.loads(response.body)["sessions"]}

        def prohibit_sidebar_read(*args, **kwargs):
            pytest.fail("workbench key discovery must not fetch sidebar rows or handle headers")

        async def workbench_keys():
            with monkeypatch.context() as patch:
                patch.setattr(manager._store, "list_webui_metadata", prohibit_sidebar_read)
                patch.setattr(manager._store, "list_handle_metadata", prohibit_sidebar_read)
                response = await get("?view=workbench-keys")
            assert response.status_code == 200
            return json.loads(response.body)["keys"]

        # A preset-only draft is valid for an open pane, but not sidebar history.
        assert await workbench_keys() == [chat, draft]
        assert await list_titles("?archived=false") == {chat: "Original"}
        await state.set_archived([chat], True)
        await state.update_metadata(chat, {"title": "Renamed"})
        assert await list_titles("?archived=false") == {}
        assert await list_titles("?archived=true") == {chat: "Renamed"}
        assert await workbench_keys() == [chat, draft]

        await state.set_archived([chat], False)
        await state.update_metadata(draft, {WEBUI_PRESET_DRAFT_KEY: False, "title": "Published"})
        manager.types.register(SessionType("extension", needs_handle=True, public_history=True))
        assert await list_titles("?archived=false") == {
            chat: "Renamed", draft: "Published", private: "Now visible",
        }
        assert await list_titles("?archived=true") == {}
        assert await state.delete(chat)
        assert await workbench_keys() == [draft, private]
        assert await list_titles("") == {draft: "Published", private: "Now visible"}


def test_catalog_and_handle_queries_exclude_subagents_in_sql_and_keep_promoted(tmp_path: Path) -> None:
    from nanobot.agent.subagent import SUBAGENT, SUBAGENT_METADATA_KEY
    from nanobot.session import sqlite_catalog, sqlite_store
    from nanobot.session.types import PARENT_SESSION_KEY

    manager = SessionManager(tmp_path)
    manager.types.register(SUBAGENT)
    store = manager._store

    # Seed public chats, private subagents (including oversized metadata), a promoted subagent,
    # and a NUL-escaped session_type key that must not be mistaken for a subagent.
    parent = manager.get_or_create("websocket:parent")
    parent.metadata["title"] = "Parent"
    manager.save(parent)

    promoted = manager.get_or_create("websocket:promoted-child")
    promoted.metadata.update({
        PARENT_SESSION_KEY: "websocket:parent",
        "webui": True,
        "title": "Promoted Check",
        SUBAGENT_METADATA_KEY: {"task_id": "promoted-child", "state": "done", "scheduled": True, "created_at": 10.0},
    })
    manager.save(promoted)

    nul_escaped = manager.get_or_create("websocket:nul-escaped")
    nul_escaped.metadata = {
        SESSION_TYPE_KEY + "\0suffix": SUBAGENT.name,
        "title": "Not a subagent",
    }
    manager.save(nul_escaped)

    for i in range(50):
        child = manager.get_or_create(f"websocket:sub-{i}")
        child.metadata.update({
            SESSION_TYPE_KEY: SUBAGENT.name,
            PARENT_SESSION_KEY: "websocket:parent",
            "webui": True,
            "extension_state": "x" * 32_768 if i == 0 else "",
            SUBAGENT_METADATA_KEY: {
                "task_id": f"sub-{i}",
                "state": "running" if i == 0 else "done",
                "scheduled": True,
                "created_at": float(i),
            },
        })
        manager.save(child)

    patterns = session_catalog_key_patterns()
    expected_public = {"websocket:parent", "websocket:promoted-child", "websocket:nul-escaped"}
    with store.transaction(write=False) as db:
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16_384)
        webui_rows = store.list_webui_metadata(key_patterns=patterns)
        assert {row["key"] for row in webui_rows} == expected_public
        handle_rows = store.list_handle_metadata()
        assert {row["key"] for row in handle_rows} == expected_public
        key_types = store.list_webui_key_types(WEBUI_SESSION_STORAGE_PREFIX)
        assert {key for key, _ in key_types} == expected_public

        # Verify SQLite uses the partial indexes for catalog, handles, active subagents, and recovery.
        handle_plan = "\n".join(
            row[3] for row in db.execute(
                f"EXPLAIN QUERY PLAN SELECT key, created_at, "
                f"{sqlite_catalog._exact_or(sqlite_catalog._HANDLE)}, "
                f"{sqlite_catalog._exact_or(sqlite_catalog._KIND)} "
                f"{sqlite_catalog._HANDLE_SOURCE} WHERE {sqlite_catalog._NOT_SUBAGENT}"
            )
        )
        assert sqlite_catalog._HANDLE_INDEX in handle_plan

        active_plan = "\n".join(
            row[3] for row in db.execute(
                f"EXPLAIN QUERY PLAN SELECT key, metadata FROM sessions "
                f"WHERE {sqlite_store._ACTIVE_SUBAGENT_FILTER} ORDER BY updated_at DESC, rowid"
            )
        )
        assert "sessions_active_subagents" in active_plan

        recovery_plan = "\n".join(
            row[3] for row in db.execute(
                f"EXPLAIN QUERY PLAN SELECT key FROM sessions "
                f"WHERE key GLOB ? AND ({sqlite_store._RECOVERY_JOURNALED_FILTER})",
                ("websocket:*",),
            )
        )
        assert "sessions_recovery_journaled" in recovery_plan

    # General list_metadata still includes private subagents for maintenance/renaming APIs.
    assert len(store.list_metadata()) == 53
    assert [key for key, _ in store.active_subagent_headers()] == ["websocket:sub-0"]
