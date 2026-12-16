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


def session_api(dst):
    service = gateway(dst)
    headers = Headers({"Authorization": f"Bearer {service.tokens.issue_api_token(60)}"})
    peer = SimpleNamespace(remote_address=("127.0.0.1", 8080))

    def get(key=None):
        path = f"/api/sessions/{quote(key, safe='')}/webui-thread" if key else "/api/sessions"
        return service.http.dispatch(peer, Request(path, headers))

    return get


@pytest.mark.asyncio
async def test_import_preserves_replay_and_display_but_not_live_permissions(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    src = manager(tmp_path / ".nanobot")
    dst = manager(tmp_path / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "desktop/config.json"))
    original = Session("websocket:one", messages=[{"role": "user", "content": "model context"}],
                       metadata={"title": "Old title", "workspace_scope": {"access_mode": "full"}})
    src.save(original)
    src.save(Session("websocket:draft", metadata={"_webui_preset_draft": True}))
    src.save(Session("websocket:hidden", metadata={"session_type": "private"}))
    src.save(Session("websocket:unknown", metadata={"session_type": None}))
    dst.save(Session(original.key, messages=[{"role": "user", "content": "new"}]))
    try:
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
    finally:
        await src.state.aclose()
        await dst.state.aclose()


@pytest.mark.asyncio
async def test_cli_chat_opens_in_desktop_after_restart_and_keeps_its_summary(tmp_path):
    src = manager(tmp_path / "source")
    dst = manager(tmp_path / "desktop")
    chat = Session("cli:one")
    chat.add_message("user", "Earlier question")
    chat.add_message("assistant", "Earlier answer")
    chat.commit_summary_checkpoint("Earlier context")
    chat.add_message("user", "Follow up")
    src.save(chat)
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "desktop/config.json"))
    [item] = profiles.preview(str(src.workspace.parent))
    try:
        await profiles.apply({"id": item["id"], "parts": ["chats"]})
    finally:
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


@pytest.mark.asyncio
async def test_display_only_chat_requires_a_fresh_preview(tmp_path):
    src = manager(tmp_path / "source")
    dst = manager(tmp_path / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "desktop/config.json"))
    src.append_history("websocket:one", [HistoryFact(HistoryKind.INPUT, {"text": "Question"})])
    [item] = profiles.preview(str(src.workspace.parent))
    src.append_history("websocket:one", [HistoryFact(HistoryKind.ANSWER, {"text": "Answer"})])
    try:
        with pytest.raises(ValueError, match="Preview changed"):
            await profiles.apply({"id": item["id"], "parts": ["chats"]})
        assert not await dst.state.list_metadata()
        [updated] = profiles.preview(str(src.workspace.parent))
        await profiles.apply({"id": updated["id"], "parts": ["chats"]})
        [row] = await dst.state.list_metadata()
        assert not (await dst.state.read(row["key"])).messages
        thread = await session_api(dst)(row["key"])
        assert b"Question" in thread.body and b"Answer" in thread.body
    finally:
        await dst.state.aclose()


@pytest.mark.asyncio
async def test_skip_same_generation_in_preview_and_at_commit(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    src = manager(tmp_path / ".nanobot")
    dst = manager(tmp_path / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "desktop/config.json"))
    original, late, fresh = [Session(f"websocket:{name}") for name in ("old", "late", "new")]
    for session in (original, late, fresh):
        src.save(session)
    dst.save(Session(original.key, generation=original.generation, messages=[{"role": "user", "content": "newer"}]))
    try:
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
    finally:
        await src.state.aclose()
        await dst.state.aclose()


def test_discovery_separates_temporary_workspaces_from_regular_profiles(tmp_path, monkeypatch):
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.setattr("tempfile.gettempdir", lambda: str(tmp_path))
    root = home / ".nanobot"
    dst = manager(home / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(home / "desktop/config.json"))
    for i, workspace in enumerate((root / "workspace", home / ".codex/test", tmp_path / "ephemeral")):
        SessionManager(workspace, sessions_root=root / "sessions").save(Session(f"websocket:{i}"))
    read = MagicMock(wraps=profiles.settings.load)
    monkeypatch.setattr(profiles.settings, "load", read)
    items = profiles.preview("")
    read.assert_called_once_with()
    assert [p["name"] for p in items if not p["other"]] == ["nanobot"]
    assert {p["name"] for p in items if p["other"]} == {"test", "ephemeral"}
    assert len(profiles.preview(str(root))) == 3


def test_auto_and_manual_import_never_offer_current_desktop_data(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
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


@pytest.mark.asyncio
async def test_desktop_only_and_explicit_model_import(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    src = tmp_path / "custom"
    src.mkdir()
    file = src / "config.json"
    file.write_text(json.dumps({
        "providers": {"openai": {"apiKey": "private-example"}},
        "agents": {"defaults": {"model": "example", "provider": "openai", "workspace": "/elsewhere"}},
        "gateway": {"port": 1234},
        "tools": {"mcpServers": {"test": {"command": "no"}}},
    }))
    dst = manager(tmp_path / "desktop")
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
    assert (await preview(dst.workspace.parent)).result == {"profiles": []}
    assert (await preview("relative")).result == {"profiles": []}
    assert (await preview(src / ".." / "custom")).result == {"profiles": []}
    assert (await preview("//server/share")).result == {"profiles": []}
    assert (await preview(file)).result == {"profiles": []}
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


@pytest.mark.asyncio
async def test_discovery_uses_registered_data_locations_once_without_running_any_install(tmp_path, monkeypatch):
    from nanobot.installation_lock import installation_state_dir
    from nanobot.update_profiles import ProfileReceipt
    from nanobot.utils.helpers import sync_workspace_templates

    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    src = manager(tmp_path / "custom")
    dst = manager(tmp_path / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "desktop/config.json"))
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
        (directory / f"{receipt.id}.json").write_text(receipt.model_dump_json())
        (directory / "broken.json").write_text("{")
    sync_workspace_templates(dst.workspace, silent=True)
    memory = Path("memory/MEMORY.md")
    (src.workspace / memory.parent).mkdir()
    (src.workspace / memory).write_text("Remember my preferred style")
    for name in ("simple", "scripted", "existing"):
        directory = src.workspace / "skills" / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(name)
    (src.workspace / "skills/scripted/script.py").write_text("raise AssertionError")
    existing = dst.workspace / "skills/existing/SKILL.md"
    existing.parent.mkdir(parents=True)
    existing.write_text("do not overwrite")
    [item] = profiles.preview("")
    assert item["chats"] == item["skills"] == 1 and item["memory"]
    assert profiles.preview(str(dst.workspace.parent)) == []
    [item] = profiles.preview(str(src.workspace.parent))
    assert (await profiles.apply({"id": item["id"], "parts": ["memory", "skills"]}))["chats"] == 0
    assert (dst.workspace / memory).read_text() == "Remember my preferred style"
    assert existing.read_text() == "do not overwrite"
    assert (dst.workspace / "skills/simple/SKILL.md").read_text() == "simple"
    assert not (dst.workspace / "skills/scripted").exists()
    [again] = profiles.preview("")
    assert not again["memory"] and not again["skills"]
    assert (await profiles.apply({"id": again["id"], "parts": ["chats"]}))["chats"] == 1
    assert profiles.preview("") == []


@pytest.mark.asyncio
async def test_failed_skill_write_stays_available_for_retry(tmp_path, monkeypatch):
    src = tmp_path / "source"
    skill = Path("skills/example/SKILL.md")
    (src / "workspace" / skill.parent).mkdir(parents=True)
    (src / "workspace" / skill).write_text("Example")
    (src / "config.json").write_text("{}")
    dst = manager(tmp_path / "desktop")
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "desktop/config.json"))
    [item] = profiles.preview(str(src))
    request = {"id": item["id"], "parts": ["skills"]}
    original = Path.open

    def fail_write(path, mode="r", *args, **kwargs):
        if "x" in mode and path.is_relative_to(dst.workspace):
            raise OSError("out of space")
        return original(path, mode, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(Path, "open", fail_write)
        with pytest.raises(OSError, match="out of space"):
            await profiles.apply(request)
    assert not (dst.workspace / skill.parent).exists()
    await profiles.apply(request)
    assert (dst.workspace / skill).read_text() == "Example"


@pytest.mark.asyncio
async def test_mid_batch_failure_rolls_back_and_leaves_closed_source_unchanged(tmp_path, monkeypatch):
    from nanobot.session.sqlite_store import SqliteSessionStore

    src = manager(tmp_path / "old")
    dst = manager(tmp_path / "new")
    profiles = LocalProfiles(dst, WebUISettingsConfig(tmp_path / "new/config.json"))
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

    try:
        with monkeypatch.context() as mp:
            mp.setattr(SqliteSessionStore, "load", interrupted)
            with pytest.raises(OSError, match="interrupted"):
                await profiles.apply(request)
        assert not await dst.state.list_metadata()
        assert (await profiles.apply(request))["chats"] == 2
        assert before == {p.name: p.read_bytes() for p in src.sessions_dir.iterdir()}
    finally:
        await dst.state.aclose()
