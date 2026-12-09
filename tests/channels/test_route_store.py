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
