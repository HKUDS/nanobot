import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import quote

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import Session, SessionManager
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.profile_import import LocalProfiles
from nanobot.webui.settings_services import WebUISettingsConfig


def gateway(dst):
    return build_gateway_services(
        config=WebSocketConfig(host="127.0.0.1"), bus=MagicMock(), session_manager=dst,
        static_dist_path=None, workspace_path=dst.workspace, config_path=dst.workspace.parent / "config.json",
        default_restrict_to_workspace=False, runtime_model_name=None,
        runtime_surface="browser", runtime_capabilities_overrides=None,
    )


def manager(root: Path) -> SessionManager:
    return SessionManager(root / "workspace", sessions_root=root / "sessions")


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData/Local"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / ".local/share"))


@pytest.fixture
async def dst(tmp_path):
    desktop = manager(tmp_path / "desktop")
    yield desktop
    await desktop.state.aclose()


@pytest.fixture
async def src(tmp_path):
    source = manager(tmp_path / ".nanobot")
    yield source
    await source.state.aclose()


@pytest.fixture
def profiles(dst):
    return LocalProfiles(dst, WebUISettingsConfig(dst.workspace.parent / "config.json"))


def session_api(dst):
    service = gateway(dst)
    headers = Headers({"Authorization": f"Bearer {service.tokens.issue_api_token(60)}"})
    peer = SimpleNamespace(remote_address=("127.0.0.1", 8080))

    def get(key=None):
        path = f"/api/sessions/{quote(key, safe='')}/webui-thread" if key else "/api/sessions"
        return service.http.dispatch(peer, Request(path, headers))

    return get


async def test_import_preserves_replay_and_display_but_not_live_permissions(src, dst, profiles):
    original = Session("websocket:one", messages=[{"role": "user", "content": "model context"}],
                       metadata={"title": "Old title", "workspace_scope": {"access_mode": "full"}})
    src.save(original)
    src.save(Session("websocket:draft", metadata={"_webui_preset_draft": True}))
    src.save(Session("websocket:hidden", metadata={"session_type": "private"}))
    src.save(Session("websocket:unknown", metadata={"session_type": None}))
    dst.save(Session(original.key, messages=[{"role": "user", "content": "new"}]))
    await src.state.append_history(original.key, [HistoryFact(HistoryKind.INPUT, {"text": "shown"})],
                                   expected_generation=original.generation)
    await src.state.set_archived([original.key], True)
    [preview] = profiles.preview("")
    assert preview["chats"] == 1
    assert "model context" not in str(preview)
    request = {"id": preview["id"], "parts": ["chats"]}
    assert (await profiles.apply(request))["chats"] == 1
    [key] = await dst.state.archived_keys()
    assert key != original.key and key.startswith("websocket:")
    imported = await dst.state.read(key)
    assert imported.messages == original.messages
    assert imported.get_history()[0]["content"] == "model context"
    result = await session_api(dst)(key)
    assert result.status_code == 200 and b"shown" in result.body
    assert imported.metadata == {"title": "Old title"}
    assert (await dst.state.project_history(key, lambda reader: reader.all_facts()))[0].content["text"] == "shown"
    assert (await dst.state.read(original.key)).messages[0]["content"] == "new"
    assert (await profiles.apply(request))["chats"] == 0
    assert profiles.preview("") == []  # nothing left to import
    assert len(await dst.state.list_metadata()) == 2
    assert len(await src.state.list_metadata()) == 4


async def test_cli_chat_opens_in_desktop_after_restart_and_keeps_its_summary(tmp_path, dst, profiles):
    src = manager(tmp_path / "source")
    chat = Session("cli:one")
    chat.add_message("user", "Earlier question")
    chat.add_message("assistant", "Earlier answer")
    chat.commit_summary_checkpoint("Earlier context")
    chat.add_message("user", "Follow up")
    src.save(chat)
    [item] = profiles.preview(str(src.workspace.parent))
    await profiles.apply({"id": item["id"], "parts": ["chats"]})
    await dst.state.aclose()
    reopened = manager(tmp_path / "desktop")
    get = session_api(reopened)
    try:
        [row] = await reopened.state.list_metadata()
        key = row["key"]
        catalog = await get()
        assert catalog.status_code == 200 and key.encode() in catalog.body
        thread = await get(key)
        assert thread.status_code == 200 and b"Earlier answer" in thread.body and b"Follow up" in thread.body
        imported = await reopened.state.read(key)
        assert imported.metadata["_last_summary"] == chat.metadata["_last_summary"]
        assert imported.get_history() == chat.get_history()
        # A copy must not come back as a new chat in its original profile.
        reverse = LocalProfiles(src, WebUISettingsConfig(tmp_path / "source/config.json"))
        assert reverse.preview(str(reopened.workspace.parent)) == []
    finally:
        await reopened.state.aclose()


async def test_display_only_chat_requires_a_fresh_preview(src, dst, profiles):
    chat = await src.state.get("websocket:one")
    await src.state.append_history(chat.key, [HistoryFact(HistoryKind.INPUT, {"text": "Question"})],
                                   expected_generation=chat.generation)
    [item] = profiles.preview(str(src.workspace.parent))
    await src.state.append_history(chat.key, [HistoryFact(HistoryKind.ANSWER, {"text": "Answer"})],
                                   expected_generation=chat.generation)
    with pytest.raises(ValueError, match="Preview changed"):
        await profiles.apply({"id": item["id"], "parts": ["chats"]})
    assert not await dst.state.list_metadata()
    [updated] = profiles.preview(str(src.workspace.parent))
    await profiles.apply({"id": updated["id"], "parts": ["chats"]})
    [row] = await dst.state.list_metadata()
    assert not (await dst.state.read(row["key"])).messages
    thread = await session_api(dst)(row["key"])
    assert b"Question" in thread.body and b"Answer" in thread.body


async def test_changed_workspace_requires_a_fresh_preview(src, dst, profiles):
    src.save(Session("websocket:one"))
    [item] = profiles.preview("")
    (src.sessions_dir / ".workspace").write_text(str(src.workspace.parent / "other"))
    with pytest.raises(ValueError, match="Preview changed"):
        await profiles.apply({"id": item["id"], "parts": ["chats"]})
    assert not await dst.state.list_metadata()


async def test_refresh_cannot_expand_an_earlier_selection(src, dst, profiles):
    old = Session("websocket:old")
    src.save(old)
    src.save(Session("websocket:new", metadata={"title": "New chat"}))
    dst.save(Session(old.key, generation=old.generation))
    [before] = profiles.preview("")
    assert before["chats"] == 1

    assert await dst.state.delete(old.key)
    request = {"id": before["id"], "parts": ["chats"]}
    assert (await profiles.apply(request))["chats"] == 1  # never restore the excluded chat
    [copied] = await dst.state.list_metadata()
    assert (await dst.state.read(copied["key"])).metadata["title"] == "New chat"
    assert await dst.state.delete(copied["key"])
    [after] = profiles.preview("")
    assert after["chats"] == 2
    with pytest.raises(ValueError, match="Preview required"):
        await profiles.apply(request)
    assert (await profiles.apply({"id": after["id"], "parts": ["chats"]}))["chats"] == 2


async def test_skip_same_generation_in_preview_and_at_commit(src, dst, profiles):
    original, late, fresh = [Session(f"websocket:{name}") for name in ("old", "late", "new")]
    for session in (original, late, fresh):
        src.save(session)
    dst.save(Session(original.key, generation=original.generation, messages=[{"role": "user", "content": "newer"}]))
    [item] = profiles.preview("")
    assert item["chats"] == 2 and item["existing"] == 1
    dst.save(Session(late.key, generation=late.generation))
    request = {"id": item["id"], "parts": ["chats"]}
    assert (await profiles.apply(request))["chats"] == 1
    assert (await profiles.apply(request))["chats"] == 0
    assert (await dst.state.read(original.key)).messages[0]["content"] == "newer"
    assert profiles.preview("") == []
    assert profiles.preview(str(src.workspace.parent)) == []
    with pytest.raises(ValueError, match="Preview required"):
        await profiles.apply(request)
    assert len(await dst.state.list_metadata()) == 3


async def test_discovery_separates_temporary_workspaces_from_regular_profiles(tmp_path, monkeypatch):
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.setattr("tempfile.gettempdir", lambda: str(tmp_path))
    root = home / ".nanobot"
    dst = manager(home / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(home / "desktop/config.json"))
    for i, workspace in enumerate((root / "workspace", home / ".codex/test", tmp_path / "ephemeral")):
        SessionManager(workspace, sessions_root=root / "sessions").save(Session(f"websocket:{i}"))
    (root / "config.json").write_text('{"providers":{"openai":{"apiKey":"example"}}}')
    read = MagicMock(wraps=profiles.settings.load)
    monkeypatch.setattr(profiles.settings, "load", read)
    items = profiles.preview("")
    read.assert_called_once_with()
    assert items[0]["name"] == "nanobot" and not items[0]["other"]
    assert {p["name"] for p in items if p["other"]} == {"test", "ephemeral"}
    for item in profiles.preview(str(root)):
        await profiles.apply({"id": item["id"], "parts": ["chats"]})
    [remaining] = profiles.preview("")
    assert remaining["models"] and remaining["name"] == "nanobot" and not remaining["chats"]
    await dst.state.aclose()


def test_auto_and_manual_import_never_offer_current_desktop_data(tmp_path):
    root = tmp_path / ".nanobot"
    dst = manager(root)
    # Another workspace in the same installation is still our own data.
    sibling = SessionManager(root / "other", sessions_root=root / "sessions")
    sibling.save(Session("websocket:other"))
    profiles = LocalProfiles(dst, WebUISettingsConfig(root / "config.json"))
    assert profiles.preview("") == profiles.preview(str(root)) == []
    # A directory can have a second spelling on case-insensitive volumes.
    alias = root.with_name(".NANOBOT")
    if alias.exists():
        assert profiles.preview(str(alias)) == []


async def test_desktop_only_and_explicit_model_import(tmp_path, monkeypatch, dst):
    src = tmp_path / "custom"
    src.mkdir()
    file = src / "config.json"
    file.write_text(json.dumps({
        "providers": {"openai": {"apiKey": "private-example"}},
        "agents": {"defaults": {"model": "example", "provider": "openai", "workspace": "/elsewhere"}},
        "gateway": {"port": 1234},
        "tools": {"mcpServers": {"test": {"command": "no"}}},
    }))
    http = gateway(dst).http
    headers = Headers({"Host": "localhost", "Origin": "http://localhost"})
    peer = SimpleNamespace(remote_address=("127.0.0.1", 8080), request=SimpleNamespace(headers=headers))

    async def preview(path):
        return await http.dispatch_webui_mutation(peer, "profile_import.preview", {"path": str(path)})

    async def capabilities():
        result = await http.dispatch(peer, Request("/webui/bootstrap", headers))
        assert result.status_code == 200
        return json.loads(result.body)["terminal"]["webui"]["capabilities"]

    marker = "webui.profile-import.v1"
    monkeypatch.setattr("nanobot.installation_receipt.is_desktop_install", lambda: False)
    headers["User-Agent"] = "Mozilla nanobot-window/overlay"
    assert marker not in await capabilities()
    assert (await preview(src)).status_code == 403
    del headers["User-Agent"]
    monkeypatch.setattr("nanobot.installation_receipt.is_desktop_install", lambda: True)
    assert marker not in await capabilities()
    assert (await preview(src)).status_code == 403
    headers["User-Agent"] = "Mozilla nanobot-window/overlay"
    assert marker in await capabilities()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.ws_http._is_trusted_proxy_authenticated_request", lambda *_: True)
        assert marker not in await capabilities()
        assert (await preview(src)).status_code == 403
    for path in (dst.workspace.parent, "relative", src / ".." / "custom", "//server/share", file):
        assert (await preview(path)).result == {"profiles": []}, path
    result = await preview(src)
    assert "private-example" not in str(result)
    [item] = result.result["profiles"]
    assert item["models"] and not http.settings.config.path.exists()
    request = {"id": item["id"], "parts": ["models"]}
    del headers["User-Agent"]
    assert (await http.dispatch_webui_mutation(peer, "profile_import.apply", request)).status_code == 403
    headers["User-Agent"] = "Mozilla nanobot-window/overlay"
    peer.remote_address = ("192.0.2.1", 8080)
    assert (await http.dispatch_webui_mutation(peer, "profile_import.apply", request)).status_code == 403
    peer.remote_address = ("127.0.0.1", 8080)
    headers["X-Forwarded-For"] = "192.0.2.1"
    assert (await http.dispatch(peer, Request("/webui/bootstrap", headers))).status_code == 403
    http.config.token_issue_secret = "test-local-secret"
    headers["Authorization"] = "Bearer test-local-secret"
    assert marker not in await capabilities()
    assert (await preview(src)).status_code == 403
    del headers["X-Forwarded-For"]
    file.write_text(file.read_text().replace("private-example", "another-example"))
    assert (await http.dispatch_webui_mutation(peer, "profile_import.apply", request)).status_code == 409
    assert not http.settings.config.path.exists()
    request["id"] = (await preview(src)).result["profiles"][0]["id"]
    assert (await http.dispatch_webui_mutation(peer, "profile_import.apply", request)).status_code == 200
    config = http.settings.config.load()
    assert config.providers.openai.api_key == "another-example"
    assert config.agents.defaults.model == "example"
    assert config.agents.defaults.workspace != "/elsewhere"
    assert not config.tools.mcp_servers and config.gateway.port != 1234
    assert (await preview(src)).result == {"profiles": []}


async def test_import_does_not_persist_desktop_environment_defaults(src, profiles, monkeypatch):
    from nanobot.config.schema import AgentDefaults

    monkeypatch.setenv("NANOBOT_AGENTS__DEFAULTS__MODEL", "host-only")
    model = AgentDefaults().model
    profiles.settings.path.write_text(json.dumps({"agents": {"defaults": {"model": model}}}))
    (src.workspace.parent / "config.json").write_text(json.dumps({"providers": {"openai": {"apiKey": "example"}}}))
    [item] = profiles.preview("")
    await profiles.apply({"id": item["id"], "parts": ["models"]})
    assert profiles.settings.load().agents.defaults.model == model


async def test_discovery_uses_registered_data_locations_once_without_running_any_install(tmp_path, dst, profiles):
    from nanobot.installation_lock import installation_state_dir
    from nanobot.update_profiles import ProfileReceipt

    src = manager(tmp_path / "custom")
    src.save(Session("cli:one", messages=[{"role": "user", "content": "hello"}]))
    for name in ("uv", "source"):
        env = str(tmp_path / name)
        receipt = ProfileReceipt(
            id=hashlib.sha256(os.fsencode(env)).hexdigest(), run_id="b" * 32,
            environment=env, python=env, package=env, version="0.5.1",
            home=str(src.workspace.parent), data_dir=str(src.workspace.parent),
            config=str(src.workspace.parent / "config.json"), workspace=str(src.workspace),
            state_path=env, log_path=env, port=0, launch_mode="unknown", pid=1, process_identity=None, active=False,
        )
        directory = installation_state_dir(env) / "profiles"
        directory.mkdir(parents=True)
        receipt_path = directory / f"{receipt.id}.json"
        receipt_path.write_text(receipt.model_dump_json())
        (directory / "broken.json").write_text("{")
    [item] = profiles.preview("")
    assert item["chats"] == 1
    assert (await profiles.apply({"id": item["id"], "parts": ["chats"]}))["chats"] == 1
    assert profiles.preview("") == []

    # A stale registration must not hide the default profile at the same data root.
    config = tmp_path / ".nanobot/config.json"
    config.write_text(json.dumps({"providers": {"openai": {"apiKey": "example"}}}))
    stale = receipt.model_copy(update={"data_dir": str(config.parent), "config": str(tmp_path / "gone.json")})
    receipt_path.write_text(stale.model_dump_json())
    [fallback] = profiles.preview("")
    assert fallback["models"] and fallback["path"] == str(config.parent)


async def test_chat_import_ignores_unselected_data(src, dst, profiles):
    src.save(Session("cli:one"))
    config = src.workspace.parent / "config.json"
    config.write_text('{"providers":{"openai":{"apiKey":"one"}}}')
    [item] = profiles.preview("")
    with pytest.raises(ValueError, match="Invalid selection"):
        await profiles.apply({"id": item["id"], "parts": ["chats", "skills"]})
    for name in ("memory/MEMORY.md", "skills/example/SKILL.md"):
        path = src.workspace / name
        path.parent.mkdir(parents=True)
        path.write_text("Unrelated")
    request = {"id": item["id"], "parts": ["chats"]}
    config.write_text('{"providers":{"openai":{"apiKey":"two"}}}')
    assert (await profiles.apply(request))["chats"] == 1
    assert not profiles.settings.path.exists()
    assert not (dst.workspace / "skills").exists()
    assert not (dst.workspace / "memory").exists()
    [remaining] = profiles.preview("")
    assert remaining["models"] and not remaining["chats"]
    src.save(Session("cli:two"))
    assert (await profiles.apply({"id": remaining["id"], "parts": ["models"]}))["models"]
    assert len(await dst.state.list_metadata()) == 1


async def test_mid_batch_failure_rolls_back_and_leaves_closed_source_unchanged(tmp_path, monkeypatch, dst, profiles):
    from nanobot.session.sqlite_store import SqliteSessionStore

    src = manager(tmp_path / "old")
    for i in range(2):
        src.save(Session(f"websocket:{i}", messages=[{"role": "user", "content": "hello"}]))
    before = {p.name: p.read_bytes() for p in src.sessions_dir.iterdir()}
    [preview] = profiles.preview(str(src.workspace.parent))
    request = {"id": preview["id"], "parts": ["chats"]}
    load = SqliteSessionStore.load

    def interrupted(store, key, **kwargs):
        if key == "websocket:1":
            raise OSError("interrupted")
        return load(store, key, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(SqliteSessionStore, "load", interrupted)
        with pytest.raises(OSError, match="interrupted"):
            await profiles.apply(request)
    assert not await dst.state.list_metadata()
    assert (await profiles.apply(request))["chats"] == 2
    assert before == {p.name: p.read_bytes() for p in src.sessions_dir.iterdir()}
