from __future__ import annotations

import json
import sqlite3
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from nanobot.channels.linear import connect as linear_connect
from nanobot.channels.linear.access import member_allowed
from nanobot.channels.linear.client import LinearApiError, LinearClient
from nanobot.channels.linear.runtime import LinearPayloadError
from nanobot.channels.linear.state import LinearStateStore
from nanobot.channels.linear.tests.test_linear import (
    _agent_webhook,
    _config,
    _installation,
    _runtime,
)
from nanobot.pairing import store as pairing_store
from nanobot.pairing.store import approve_code, generate_code


def _isolated_pairing(monkeypatch: pytest.MonkeyPatch, case_dir: Path) -> Any:
    ctx = monkeypatch.context()
    pairing_path = case_dir / "pairing.json"

    class _PairingContext:
        def __enter__(self) -> pytest.MonkeyPatch:
            mp = ctx.__enter__()
            mp.setattr(pairing_store, "_store_path", lambda: pairing_path)
            return mp

        def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> Any:
            return ctx.__exit__(exc_type, exc, tb)

    return _PairingContext()


def connection(nodes: list[dict[str, Any]], cursor: str | None = None) -> dict[str, Any]:
    return {"nodes": nodes, "pageInfo": {"hasNextPage": cursor is not None, "endCursor": cursor}}


def test_upgrade_and_legacy_override_member_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Upgrading from pre-member-access schema preserves installation and pairing fallback.
    upgrade_dir = tmp_path / "upgrade"
    upgrade_dir.mkdir()
    with _isolated_pairing(monkeypatch, upgrade_dir):
        path = upgrade_dir / "state.sqlite3"
        original = _installation()
        with sqlite3.connect(path) as conn:
            conn.execute("""CREATE TABLE installations (
                organization_id TEXT PRIMARY KEY, oauth_client_id TEXT NOT NULL,
                app_user_id TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL,
                expires_at REAL NOT NULL, scope_json TEXT NOT NULL,
                organization_name TEXT NOT NULL, updated_at REAL NOT NULL
            )""")
            conn.execute(
                "INSERT INTO installations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (original.organization_id, original.oauth_client_id, original.app_user_id,
                 original.access_token, original.refresh_token, original.expires_at,
                 json.dumps(original.scope), original.organization_name, 1),
            )
        approve_code(generate_code("linear", "user-1"))
        config = _config()
        config.allow_from = []

        migrated = LinearStateStore(path)
        assert migrated.list_installations(config.client_id) == [original]
        assert migrated.member_access(config.client_id, "org-1", "user-1") is None
        assert member_allowed(config, migrated, "org-1", "user-1")
        migrated.set_member_access(config.client_id, "org-1", "user-1", allowed=False)

        reopened = LinearStateStore(path)
        assert reopened.installation("org-1") == original
        assert not member_allowed(config, reopened, "org-1", "user-1")
        with sqlite3.connect(path) as conn:
            row = conn.execute(
                "SELECT access_token, refresh_token, authorized_at FROM installations "
                "WHERE organization_id = ?", ("org-1",),
            ).fetchone()
        assert row == (original.access_token, original.refresh_token, 0)

    # Explicit member choice overrides every legacy fallback and survives restart.
    for legacy in ("pairing", "allowlist", "wildcard", "none"):
        case_dir = tmp_path / f"legacy_{legacy}"
        case_dir.mkdir()
        with _isolated_pairing(monkeypatch, case_dir):
            config = _config()
            config.allow_from = ["*"] if legacy == "wildcard" else ["user-1"] if legacy == "allowlist" else []
            if legacy == "pairing":
                approve_code(generate_code("linear", "user-1"))
            state = LinearStateStore(case_dir / "state.sqlite3")
            state.save_installation(_installation())
            assert member_allowed(config, state, "org-1", "user-1") is (legacy != "none"), legacy
            state.set_member_access(config.client_id, "org-1", "user-1", allowed=False)
            approve_code(generate_code("linear", "user-1"))
            reopened = LinearStateStore(state.path)
            assert not member_allowed(config, reopened, "org-1", "user-1"), legacy
            reopened.set_member_access(config.client_id, "org-1", "user-1", allowed=True)
            assert member_allowed(config, state, "org-1", "user-1"), legacy


def test_installation_scoping_removal_and_reauthorization_member_choices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Access is scoped to app and workspace.
    scope_dir = tmp_path / "scope"
    scope_dir.mkdir()
    with _isolated_pairing(monkeypatch, scope_dir):
        state = LinearStateStore(scope_dir / "state.sqlite3")
        state.save_installation(_installation())
        state.save_installation(replace(_installation(), organization_id="org-2"))
        config = _config()
        config.allow_from = []
        state.set_member_access(config.client_id, "org-1", "user-1", allowed=True)
        assert not member_allowed(config, state, "org-2", "user-1")
        with pytest.raises(ValueError, match="not connected"):
            state.set_member_access("other-client", "org-1", "user-1", allowed=True)
        state.save_installation(replace(_installation(), oauth_client_id="other-client"))
        assert not member_allowed(config, state, "org-1", "user-1")
        state.delete_installation("org-1")
        assert not member_allowed(config, state, "org-1", "user-1")

    # Removing workspace forgets member choices only for that installation.
    remove_dir = tmp_path / "remove"
    remove_dir.mkdir()
    state = LinearStateStore(remove_dir / "state.sqlite3")
    first = _installation()
    second = replace(first, organization_id="org-2")
    state.save_installation(first)
    state.save_installation(second)
    state.set_member_access(first.oauth_client_id, "org-1", "user-1", allowed=True)
    state.set_member_access(first.oauth_client_id, "org-1", "user-2", allowed=False)
    state.set_member_access(first.oauth_client_id, "org-2", "user-1", allowed=True)

    state.delete_installation("org-1")

    assert state.installation("org-1") is None
    assert state.member_access(first.oauth_client_id, "org-1", "user-1") is None
    assert state.member_access(first.oauth_client_id, "org-1", "user-2") is None
    assert state.installation("org-2") == second
    assert state.member_access(first.oauth_client_id, "org-2", "user-1") is True
    state.save_installation(first)
    assert state.member_access(first.oauth_client_id, "org-1", "user-1") is None

    # Reauthorize keeps choices, while remove + reconnect falls back to legacy pairing.
    for paired in (False, True):
        for allowed in (False, True):
            case_dir = tmp_path / f"reauth_{paired}_{allowed}"
            case_dir.mkdir()
            with _isolated_pairing(monkeypatch, case_dir):
                config = _config()
                config.allow_from = []
                if paired:
                    approve_code(generate_code("linear", "user-1"))
                state = LinearStateStore(case_dir / "state.sqlite3")
                inst = _installation()
                state.save_installation(inst)
                state.save_installation(replace(inst, organization_id="org-2"))
                state.set_member_access(config.client_id, "org-1", "user-1", allowed=allowed)
                state.set_member_access(config.client_id, "org-2", "user-1", allowed=not allowed)

                renewed = replace(inst, access_token="renewed", refresh_token="renewed-refresh")
                state.save_installation(renewed)
                reopened = LinearStateStore(state.path)
                assert len(reopened.list_installations(config.client_id)) == 2
                assert member_allowed(config, reopened, "org-1", "user-1") is allowed
                assert member_allowed(config, reopened, "org-2", "user-1") is not allowed

                reopened.delete_installation("org-1")
                assert not member_allowed(config, reopened, "org-1", "user-1")
                reopened.save_installation(renewed)
                assert member_allowed(config, reopened, "org-1", "user-1") is paired
                assert member_allowed(config, reopened, "org-2", "user-1") is not allowed


async def test_directory_pagination_filtering_avatars_and_fail_closed(tmp_path: Path) -> None:
    # Paginates teams and members, filters apps/inactive users, and deduplicates.
    pag_dir = tmp_path / "paginate"
    pag_dir.mkdir()
    state = LinearStateStore(pag_dir / "state.sqlite3")
    state.save_installation(_installation())
    calls: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        variables = body["variables"]
        calls.append(variables)
        assert request.headers["Authorization"] == "Bearer access"
        if "NanobotMemberTeams" in body["query"]:
            teams = (
                connection([{"id": "t1", "name": "One"}], "team-next")
                if not variables["after"]
                else connection([{"id": "t2", "name": "Two"}])
            )
            return httpx.Response(200, json={"data": {"teams": teams}})
        assert "avatarUrl" in body["query"]
        human = {"id": "u1", "name": "Yongru", "active": True, "app": False,
                 "avatarUrl": "https://public.linear.app/u1/avatar"}
        if variables["team"] == "t1" and not variables["after"]:
            members = connection([human, {**human, "id": "bot", "app": True}], "member-next")
        elif variables["after"]:
            members = connection([{**human, "id": "inactive", "active": False}])
        else:
            members = connection([human])
        return httpx.Response(200, json={"data": {"team": {"members": members}}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = LinearClient(_config(), state, http)
        assert await client.list_members("org-1") == [{
            "id": "u1", "name": "Yongru", "teams": ["One", "Two"],
            "avatar_url": "https://public.linear.app/u1/avatar",
        }]
    assert len(calls) == 5

    # Filtered lookup sends user_id filter.
    filter_dir = tmp_path / "filtered"
    filter_dir.mkdir()
    client = LinearClient(_config(), LinearStateStore(filter_dir / "state.sqlite3"))
    client.graphql = AsyncMock(side_effect=[
        {"teams": connection([{"id": "t1", "name": "Team"}])},
        {"team": {"members": connection([{"id": "u1", "name": "Yongru", "active": True, "app": False}])}},
    ])
    try:
        members = await client.list_members("org-1", user_id="u1")
        assert len(members) == 1
        assert members[0]["avatar_url"] is None
        assert client.graphql.call_args.args[2]["filter"] == {"id": {"eq": "u1"}}
    finally:
        await client.close()

    # Missing or invalid avatars normalize to None.
    for i, avatar in enumerate((None, 42, {"url": "unexpected"})):
        avatar_dir = tmp_path / f"avatar_{i}"
        avatar_dir.mkdir()
        client = LinearClient(_config(), LinearStateStore(avatar_dir / "state.sqlite3"))
        client.graphql = AsyncMock(side_effect=[
            {"teams": connection([{"id": "t1", "name": "Team"}])},
            {"team": {"members": connection([
                {"id": "u1", "name": "Yongru", "active": True, "app": False, "avatarUrl": avatar},
            ])}},
        ])
        try:
            assert (await client.list_members("org-1"))[0]["avatar_url"] is None, avatar
        finally:
            await client.close()

    # Incomplete directory responses fail closed.
    incomplete_responses = [
        {"teams": {"nodes": []}},
        {"teams": {"nodes": [], "pageInfo": {"hasNextPage": True, "endCursor": None}}},
        {"teams": connection([{"id": "t1"}])},
    ]
    for i, response in enumerate(incomplete_responses):
        inc_dir = tmp_path / f"incomplete_{i}"
        inc_dir.mkdir()
        client = LinearClient(_config(), LinearStateStore(inc_dir / "state.sqlite3"))
        client.graphql = AsyncMock(return_value=response)
        try:
            with pytest.raises(LinearApiError):
                await client.list_members("org-1")
        finally:
            await client.close()

    # Repeated cursor fails closed instead of looping or returning partial roster.
    repeat_dir = tmp_path / "repeated_cursor"
    repeat_dir.mkdir()
    client = LinearClient(_config(), LinearStateStore(repeat_dir / "state.sqlite3"))
    client.graphql = AsyncMock(return_value={"teams": connection([], "repeated")})
    try:
        with pytest.raises(LinearApiError, match="repeated"):
            await client.list_members("org-1")
        assert client.graphql.await_count == 2
    finally:
        await client.close()


async def test_member_management_reads_saves_and_rejects_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Reads effective access and saves changes without pairing.
    ok_dir = tmp_path / "ok"
    ok_dir.mkdir()
    with _isolated_pairing(monkeypatch, ok_dir) as mp:
        config = _config()
        config.allow_from = []
        state = LinearStateStore(ok_dir / "state.sqlite3")
        state.save_installation(_installation())
        fake = AsyncMock()
        fake.list_members.return_value = [{"id": "user-1", "name": "Yongru", "teams": ["Team"],
                                           "avatar_url": "https://public.linear.app/user-1/avatar"}]
        mp.setattr(linear_connect, "_load_linear_config", lambda: config)
        mp.setattr(linear_connect, "LinearStateStore", lambda: state)
        mp.setattr(linear_connect, "LinearClient", lambda *_args: fake)
        store = linear_connect.LinearConnectStore()
        params = {"operation": ["members"], "organization_id": ["org-1"]}
        assert (await store.handle("start", params))["members"][0]["allowed"] is False
        for value in ("true", "false"):
            result = await store.handle(
                "start", {**params, "operation": ["member_access"], "user_id": ["user-1"], "allowed": [value]},
            )
            assert result["status"] == "member_access_saved"
            assert result["members"][0]["allowed"] is (value == "true")
            assert result["members"][0]["avatar_url"] == "https://public.linear.app/user-1/avatar"
        assert not member_allowed(config, state, "org-1", "user-1")
        fake.close.assert_awaited()

    # Failed management operations never grant access.
    for failure in ("unavailable", "out_of_scope", "invalid_boolean", "other_app"):
        case_dir = tmp_path / f"fail_{failure}"
        case_dir.mkdir()
        with _isolated_pairing(monkeypatch, case_dir) as mp:
            state = LinearStateStore(case_dir / "state.sqlite3")
            state.save_installation(
                replace(_installation(), oauth_client_id="other" if failure == "other_app" else "client-id")
            )
            fake = AsyncMock()
            fake.list_members.return_value = []
            if failure == "unavailable":
                fake.list_members.side_effect = LinearApiError("Rate limited", retryable=True)
            mp.setattr(linear_connect, "_load_linear_config", _config)
            mp.setattr(linear_connect, "LinearStateStore", lambda: state)
            mp.setattr(linear_connect, "LinearClient", lambda *_args: fake)
            with pytest.raises(linear_connect.ChannelConnectError):
                await linear_connect.LinearConnectStore().handle("start", {
                    "operation": ["member_access"], "organization_id": ["org-1"],
                    "user_id": ["user-1"], "allowed": ["yes" if failure == "invalid_boolean" else "true"],
                })
            assert state.member_access("client-id", "org-1", "user-1") is None, failure


async def test_webhook_admission_enforces_access_rechecks_membership_and_handles_download_revocation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Enabled member runs without pairing; disabling blocks even /stop despite wildcard + pairing.
    enabled_dir = tmp_path / "enabled"
    enabled_dir.mkdir()
    with _isolated_pairing(monkeypatch, enabled_dir):
        channel, client = _runtime(enabled_dir)
        channel.config.allow_from = []
        channel._state.set_member_access("client-id", "org-1", "user-1", allowed=True)
        await channel._process_webhook("enabled", _agent_webhook())
        inbound = await channel.bus.consume_inbound()
        assert inbound.sender_id == "user-1"
        assert inbound.session_key == "linear:org-1:session-1"
        channel._state.set_member_access("client-id", "org-1", "user-1", allowed=False)
        channel.config.allow_from = ["*"]
        approve_code(generate_code("linear", "user-1"))
        await channel._process_webhook("disabled", _agent_webhook())
        await channel._process_webhook("disabled-stop", _agent_webhook(action="prompted", signal="stop"))
        assert channel.bus.inbound.empty()
        assert "Access is disabled" in client.activities[-1]["content"]["body"]

    # Admission rechecks membership and never uses stale approvals.
    for failure in ("departed", "api_error"):
        case_dir = tmp_path / f"recheck_{failure}"
        case_dir.mkdir()
        with _isolated_pairing(monkeypatch, case_dir):
            channel, client = _runtime(case_dir)
            client.list_members = AsyncMock(return_value=[])
            expected: type[Exception] = LinearPayloadError
            if failure == "api_error":
                client.list_members.side_effect = LinearApiError("Unavailable", retryable=True)
                expected = LinearApiError
            with pytest.raises(expected):
                await channel._process_webhook("no-access", _agent_webhook())
            assert channel.bus.inbound.empty(), failure
            assert client.downloads == [], failure
            assert client.activities == [], failure

    # Revocation during attachment download is checked before publish.
    race_dir = tmp_path / "race"
    race_dir.mkdir()
    with _isolated_pairing(monkeypatch, race_dir):
        channel, _client = _runtime(race_dir)

        async def revoke_during_download(*_args: Any, **_kwargs: Any) -> tuple[list[str], list[str]]:
            channel._state.set_member_access("client-id", "org-1", "user-1", allowed=False)
            return [], []

        channel._download_prompt_media = revoke_during_download
        await channel._process_webhook("race", _agent_webhook())
        assert channel.bus.inbound.empty()
