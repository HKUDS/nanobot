from __future__ import annotations

from pathlib import Path

from nanobot.channels.route_store import SessionRoute, SessionRouteStore


def test_route_store_persists_sanitized_multi_routes_across_restarts(tmp_path: Path) -> None:
    db_path = tmp_path / "delivery" / "routes.sqlite3"
    store = SessionRouteStore(db_path)

    store.upsert(
        "slack:C123:1700000000.000100",
        SessionRoute(
            channel="slack",
            chat_id="C123",
            metadata={
                "slack": {"thread_ts": "1700000000.000100", "ephemeral_token": "secret"},
                "sender_name": "Alice",
                "webui_turn_id": "turn-1",
            },
            route_id="default",
        ),
        primary=True,
    )
    store.upsert(
        "slack:C123:1700000000.000100",
        SessionRoute(
            channel="websocket",
            chat_id="mirror-chat",
            metadata={"webui_turn_id": "turn-1"},
            generation="gen-1",
            route_id="webui-mirror",
            interactive=True,
        ),
        primary=False,
    )

    # Re-open from SQLite to confirm durability and isolation from session storage.
    reopened = SessionRouteStore(db_path)
    routes = reopened.list_routes("slack:C123:1700000000.000100")
    assert len(routes) == 2
    assert routes[0].channel == "slack"
    assert routes[0].chat_id == "C123"
    assert routes[0].metadata == {"slack": {"thread_ts": "1700000000.000100"}}
    assert routes[1].channel == "websocket"
    assert routes[1].chat_id == "mirror-chat"
    assert routes[1].generation == "gen-1"
    assert routes[1].interactive is True

    reopened.remove_route("slack:C123:1700000000.000100", "webui-mirror")
    assert [r.route_id for r in reopened.list_routes("slack:C123:1700000000.000100")] == ["default"]

    reopened.clear_session("slack:C123:1700000000.000100")
    assert reopened.list_routes("slack:C123:1700000000.000100") == []


def test_route_store_in_memory_primary_promotion() -> None:
    store = SessionRouteStore()
    store.upsert("s1", SessionRoute(channel="telegram", chat_id="1", route_id="r1"), primary=True)
    store.upsert("s1", SessionRoute(channel="websocket", chat_id="w1", route_id="r2"), primary=False)
    assert [r.route_id for r in store.list_routes("s1")] == ["r1", "r2"]

    store.upsert("s1", SessionRoute(channel="websocket", chat_id="w1", route_id="r2"), primary=True)
    assert store.primary_route("s1") == SessionRoute(channel="websocket", chat_id="w1", route_id="r2")


def test_route_store_skips_redundant_disk_io_on_cached_reads_and_unchanged_upserts(
    tmp_path: Path,
    monkeypatch,
) -> None:
    db_path = tmp_path / "delivery" / "routes.sqlite3"
    store = SessionRouteStore(db_path)
    route = SessionRoute(
        channel="telegram",
        chat_id="1001",
        metadata={"message_thread_id": 7},
        generation="gen-1",
    )
    store.upsert("telegram:1001:topic:7", route, primary=True)

    # Cached reads and identical upserts must not touch SQLite at all.
    def _forbid_io(*_args, **_kwargs):
        raise AssertionError("unexpected SQLite I/O on cached read or unchanged upsert")

    monkeypatch.setattr(store, "_open_db", _forbid_io)
    assert store.primary_route("telegram:1001:topic:7") == route
    assert store.list_routes("telegram:1001:topic:7") == [route]
    store.upsert("telegram:1001:topic:7", route, primary=True)

    # A changed route (e.g. new generation) must persist and survive reopen.
    monkeypatch.undo()
    updated = SessionRoute(
        channel="telegram",
        chat_id="1001",
        metadata={"message_thread_id": 7},
        generation="gen-2",
    )
    store.upsert("telegram:1001:topic:7", updated, primary=True)
    reopened = SessionRouteStore(db_path)
    assert reopened.primary_route("telegram:1001:topic:7") == updated

    # Context-managed persistent mode reuses one WAL connection and closes cleanly on exit.
    with SessionRouteStore(db_path) as persistent:
        assert persistent._db is not None
        assert persistent.primary_route("telegram:1001:topic:7") == updated
        monkeypatch.setattr(persistent, "_open_db", _forbid_io)
        persistent.upsert(
            "telegram:1001:topic:7",
            SessionRoute(
                channel="telegram",
                chat_id="1001",
                metadata={"message_thread_id": 7},
                generation="gen-3",
            ),
            primary=True,
        )
    assert persistent._db is None
    assert SessionRouteStore(db_path).primary_route("telegram:1001:topic:7") == SessionRoute(
        channel="telegram",
        chat_id="1001",
        metadata={"message_thread_id": 7},
        generation="gen-3",
    )
