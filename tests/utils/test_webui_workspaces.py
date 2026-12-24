import os
import stat
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScopeError,
    default_workspace_scope,
)
from nanobot.session.manager import SessionManager
from nanobot.session.sqlite_store import SqliteSessionStore
from nanobot.webui.workspace_browser import browse_workspace_directories, workspace_locations
from nanobot.webui.workspaces import (
    WebUIWorkspaceController,
    read_webui_default_access_mode,
    read_webui_workspace_state,
    webui_workspace_state_path,
    workspaces_payload,
    write_webui_default_access_mode,
)


def test_workspace_state_and_payload_defaults(tmp_path, monkeypatch) -> None:
    case1 = tmp_path / "defaults"
    case1.mkdir()
    default = case1 / "default"
    default.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case1 / "webui")

        state = read_webui_workspace_state()
        assert state["default_access_mode"] == "default"
        assert webui_workspace_state_path() == case1 / "webui" / "workspace-state.json"

        payload = workspaces_payload(
            default_workspace=default,
            default_restrict_to_workspace=False,
            can_change_project=True,
        )
        assert payload["default_scope"]["project_path"] == str(default.resolve())
        assert payload["default_scope"]["access_mode"] == "full"
        assert payload["default_access_mode"] == "default"
        assert payload["controls"]["can_change_project"] is True

        hidden_payload = workspaces_payload(
            default_workspace=default,
            default_restrict_to_workspace=False,
            can_change_project=False,
        )
        assert hidden_payload["controls"]["can_change_project"] is False

        assert write_webui_default_access_mode("full") is True
        assert write_webui_default_access_mode("full") is False
        updated_payload = workspaces_payload(
            default_workspace=default,
            default_restrict_to_workspace=True,
            can_change_project=True,
        )
        assert updated_payload["default_access_mode"] == "full"
        assert updated_payload["default_scope"]["project_path"] == str(default.resolve())
        assert updated_payload["default_scope"]["access_mode"] == "full"

    case2 = tmp_path / "legacy_restricted"
    case2.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case2 / "webui")
        assert write_webui_default_access_mode("restricted") is False
        assert read_webui_default_access_mode() == "default"


async def test_webui_default_and_indexed_scope_resolution(tmp_path, monkeypatch) -> None:
    case1 = tmp_path / "unscoped"
    case1.mkdir()
    default = case1 / "default"
    default.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case1 / "webui")
        sessions = SessionManager(case1 / "sessions")
        sessions.save(sessions.get_or_create("websocket:old-chat"))
        write_webui_default_access_mode("full")
        controller = WebUIWorkspaceController(
            session_manager=sessions,
            default_workspace=default,
            default_restrict_to_workspace=True,
        )

        scope = controller.scope_for_session_key("websocket:old-chat")
        new_scope = await controller.scope_for_new_chat({}, can_change_project=True)
        assert scope.project_path == default.resolve()
        assert scope.access_mode == "full"
        assert new_scope.access_mode == "full"

        webui_default = controller.default_scope()
        missing = controller.scope_for_indexed_metadata(
            None, scope_present=False, default_scope=webui_default,
        )
        explicit_null = controller.scope_for_indexed_metadata(
            None, scope_present=True, default_scope=webui_default,
        )
        assert missing.access_mode == "full"
        assert explicit_null.access_mode == "restricted"

    for idx, scope_present in enumerate((False, True)):
        case_dir = tmp_path / f"authority_{idx}"
        case_dir.mkdir()
        case_default = case_dir / "default"
        case_default.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda d=case_dir: d / "webui")
            sessions = SessionManager(case_dir / "sessions")
            session = sessions.get_or_create("websocket:legacy")
            if scope_present:
                session.metadata[WORKSPACE_SCOPE_METADATA_KEY] = None
            sessions.save(session)
            write_webui_default_access_mode("full")
            controller = WebUIWorkspaceController(
                session_manager=sessions,
                default_workspace=case_default,
                default_restrict_to_workspace=True,
            )

            client_scope = await controller.scope_for_message(
                {}, chat_id="legacy", chat_running=False, can_change_project=False,
            )
            owner_scope = await controller.scope_for_message(
                {}, chat_id="legacy", chat_running=False, can_change_project=True,
            )
            assert client_scope.project_path == case_default.resolve(), scope_present
            assert client_scope.access_mode == "restricted", scope_present
            assert owner_scope.access_mode == ("restricted" if scope_present else "full"), scope_present
            assert sessions.read_session_metadata("websocket:legacy")["metadata"] == session.metadata


async def test_explicit_session_scope_lookup_and_store_freshness(tmp_path, monkeypatch) -> None:
    case1 = tmp_path / "explicit"
    case1.mkdir()
    default = case1 / "default"
    project = case1 / "project"
    default.mkdir()
    project.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case1 / "webui")
        sessions = SessionManager(case1 / "sessions")
        controller = WebUIWorkspaceController(
            session_manager=sessions,
            default_workspace=default,
            default_restrict_to_workspace=True,
        )
        explicit = default_workspace_scope(project, restrict_to_workspace=False)
        await controller.persist_scope("explicit-chat", explicit)

        def fail_full_read(_key: str) -> None:
            raise AssertionError("scope lookup should not read full session history")

        mp.setattr(sessions, "read_session_file", fail_full_read)
        scope = controller.scope_for_session_key("websocket:explicit-chat")
        assert scope.project_path == project.resolve()
        assert scope.access_mode == "full"

    case2 = tmp_path / "fresh_store"
    case2.mkdir()
    default2 = case2 / "default"
    project2 = case2 / "project"
    default2.mkdir()
    project2.mkdir()
    workspace = case2 / "session-data"
    full_scope = default_workspace_scope(project2, restrict_to_workspace=False)
    restricted_scope = default_workspace_scope(project2, restrict_to_workspace=True)

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case2 / "webui")
        residual_sessions = SessionManager(workspace)
        residual = residual_sessions.get_or_create("websocket:cached")
        residual.metadata[WORKSPACE_SCOPE_METADATA_KEY] = full_scope.metadata()
        residual_sessions.save(residual)

        store = MagicMock(spec=SqliteSessionStore)
        store.read_metadata.side_effect = [
            {
                "key": "websocket:cached",
                "created_at": None,
                "updated_at": None,
                "metadata": {WORKSPACE_SCOPE_METADATA_KEY: full_scope.metadata()},
            },
            {
                "key": "websocket:cached",
                "created_at": None,
                "updated_at": None,
                "metadata": {WORKSPACE_SCOPE_METADATA_KEY: restricted_scope.metadata()},
            },
        ]
        sessions = SessionManager(workspace)
        mp.setattr(sessions._store, "read_metadata", store.read_metadata)
        controller = WebUIWorkspaceController(
            session_manager=sessions,
            default_workspace=default2,
            default_restrict_to_workspace=True,
        )

        first = controller.scope_for_session_key("websocket:cached")
        second = controller.scope_for_session_key("websocket:cached")
        assert first.project_path == project2.resolve()
        assert first.access_mode == "full"
        assert second.project_path == project2.resolve()
        assert second.access_mode == "restricted"
        assert store.read_metadata.call_count == 2


async def test_draft_staging_locking_and_project_selection(tmp_path, monkeypatch) -> None:
    case1 = tmp_path / "staging"
    case1.mkdir()
    default = case1 / "default"
    project = case1 / "project"
    default.mkdir()
    project.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case1 / "webui")
        sessions = SessionManager(case1 / "sessions")
        controller = WebUIWorkspaceController(
            session_manager=sessions,
            default_workspace=default,
            default_restrict_to_workspace=True,
        )
        scope = default_workspace_scope(project, restrict_to_workspace=False)

        await controller.stage_scope("draft-chat", default_workspace_scope(default, True))
        await controller.stage_scope("draft-chat", scope)
        assert sessions.list_sessions() == []
        assert controller.scope_for_session_key("websocket:draft-chat") == scope

        await controller.persist_scope("draft-chat", scope)
        assert [item["key"] for item in sessions.list_sessions()] == ["websocket:draft-chat"]
        with pytest.raises(WorkspaceScopeError, match="project_locked"):
            await controller.stage_scope("draft-chat", default_workspace_scope(default, True))
        await controller.stage_scope("draft-chat", default_workspace_scope(project, True))
        assert controller.scope_for_session_key("websocket:draft-chat").access_mode == "restricted"

        await controller.persist_scope(
            "remote-chat",
            default_workspace_scope(project, restrict_to_workspace=False),
        )
        reduced = await controller.scope_for_set_request(
            {"workspace_scope": {"project_path": str(project), "access_mode": "restricted"}},
            chat_id="remote-chat",
            chat_running=False,
            can_change_project=True,
        )
        assert reduced.project_path == project.resolve()
        assert reduced.access_mode == "restricted"

    case2 = tmp_path / "missing_bound"
    case2.mkdir()
    missing_proj = case2 / "project"
    missing_proj.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: case2 / "webui")
        sessions = SessionManager(case2 / "sessions")
        controller = WebUIWorkspaceController(
            session_manager=sessions, default_workspace=case2, default_restrict_to_workspace=True,
        )
        await controller.persist_scope("missing-project", default_workspace_scope(missing_proj, True))
        missing_proj.rmdir()
        with pytest.raises(WorkspaceScopeError, match="project_locked"):
            await controller.persist_scope("missing-project", default_workspace_scope(case2, True))
        saved = sessions.read_session_metadata("websocket:missing-project")
        assert saved["metadata"][WORKSPACE_SCOPE_METADATA_KEY]["project_path"] == str(missing_proj)

    selection_cases = [
        (False, "default", "restricted"),
        (True, "default", "full"),
        (False, "other", "restricted"),
        (False, "other", "full"),
    ]
    for idx, (default_restricted, project_name, access_mode) in enumerate(selection_cases):
        case_dir = tmp_path / f"select_{idx}"
        case_dir.mkdir()
        case_default = case_dir / "default"
        case_other = case_dir / "other"
        case_default.mkdir()
        case_other.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda d=case_dir: d / "webui")
            controller = WebUIWorkspaceController(
                session_manager=None,
                default_workspace=case_default,
                default_restrict_to_workspace=default_restricted,
            )
            requested_path = case_dir / project_name
            selected = await controller.scope_for_new_chat(
                {"workspace_scope": {"project_path": str(requested_path), "access_mode": access_mode}},
                can_change_project=True,
            )
            assert selected.project_path == requested_path.resolve(), (default_restricted, project_name, access_mode)
            assert selected.access_mode == access_mode, (default_restricted, project_name, access_mode)

    untrusted_dir = tmp_path / "untrusted"
    untrusted_dir.mkdir()
    u_default = untrusted_dir / "default"
    u_other = untrusted_dir / "other"
    u_default.mkdir()
    u_other.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: untrusted_dir / "webui")
        controller = WebUIWorkspaceController(
            session_manager=None, default_workspace=u_default, default_restrict_to_workspace=True,
        )
        with pytest.raises(
            WorkspaceScopeError, match="project selection is unavailable for this connection",
        ):
            await controller.scope_for_new_chat(
                {"workspace_scope": {"project_path": str(u_other), "access_mode": "restricted"}},
                can_change_project=False,
            )


async def test_recent_and_favorite_projects_persistence(tmp_path, monkeypatch) -> None:
    recent_dir = tmp_path / "recent"
    recent_dir.mkdir()
    r_default = recent_dir / "default"
    r_project = recent_dir / "project"
    r_default.mkdir()
    r_project.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: recent_dir / "webui")
        controller = WebUIWorkspaceController(
            session_manager=None, default_workspace=r_default, default_restrict_to_workspace=True,
        )
        scope = await controller.scope_for_new_chat(
            {WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(r_project), "access_mode": "restricted"}},
            can_change_project=True,
        )
        await controller.stage_scope("first", scope)
        await controller.stage_scope("second", scope)
        restarted = WebUIWorkspaceController(
            session_manager=None, default_workspace=r_default, default_restrict_to_workspace=True,
        )
        payload = restarted.payload(can_change_project=True)
        assert payload["recent_projects"] == [{"name": "project", "path": str(r_project)}]
        assert payload["default_scope"]["project_path"] == str(r_default)
        assert payload["default_scope"]["access_mode"] == "restricted"
        assert payload["controls"]["can_change_project"] is True

        other = recent_dir / "other" / "project"
        other.mkdir(parents=True)
        restarted.resolve_project(str(other))
        recent = restarted.payload(can_change_project=True)["recent_projects"]
        assert [item["path"] for item in recent] == [str(other), str(r_project)]
        other.rmdir()
        assert restarted.payload(can_change_project=True)["recent_projects"] == payload["recent_projects"]

    fav_dir = tmp_path / "favorites"
    fav_dir.mkdir()
    f_default, alpha, beta = (fav_dir / name for name in ("default", "alpha", "beta"))
    for folder in (f_default, alpha, beta):
        folder.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: fav_dir / "webui")
        controller = WebUIWorkspaceController(
            session_manager=None, default_workspace=f_default, default_restrict_to_workspace=True,
        )
        controller.set_favorite_project(str(beta), True)
        controller.set_favorite_project(str(alpha), True)
        controller.set_favorite_project(str(beta), True)
        controller.resolve_project(str(alpha))
        restarted = WebUIWorkspaceController(
            session_manager=None, default_workspace=f_default, default_restrict_to_workspace=True,
        )
        payload = restarted.payload(can_change_project=True)
        assert [item["path"] for item in payload["favorite_projects"]] == [str(beta), str(alpha)]
        assert [item["path"] for item in payload["recent_projects"]] == [str(alpha)]
        assert payload["default_scope"]["project_path"] == str(f_default)
        assert payload["default_scope"]["access_mode"] == "restricted"
        beta.rmdir()
        assert restarted.set_favorite_project(str(beta), False) == [{"name": "alpha", "path": str(alpha)}]
        with pytest.raises(WorkspaceScopeError, match="existing directory"):
            restarted.set_favorite_project(str(beta), True)


def test_locations_use_the_host_desktop_without_creating_it(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    desktop = tmp_path / "Synced Desktop"
    monkeypatch.setattr("nanobot.webui.workspace_browser.user_desktop_path", lambda: desktop)
    assert workspace_locations()["desktop"] is None
    desktop.mkdir()
    assert workspace_locations()["desktop"] == str(desktop)
    assert workspace_locations()["home"] == str(Path.home())


@pytest.mark.skipif(sys.platform != "win32", reason="requires the Windows drive inventory")
def test_locations_include_the_windows_system_drive() -> None:
    system_drive = Path(os.environ["SystemRoot"]).anchor
    assert any(drive["path"] == system_drive and drive["fixed"] for drive in workspace_locations()["drives"])


def test_directory_browser_filters_folders_and_exposes_navigation(tmp_path: Path) -> None:
    (tmp_path / "Beta").mkdir()
    (tmp_path / "alpha").mkdir()
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "secret.txt").write_text("file contents")
    result = browse_workspace_directories(str(tmp_path), default_workspace=tmp_path)
    assert [entry["name"] for entry in result["entries"]] == ["alpha", "Beta"]
    assert result["path"] == str(tmp_path)
    assert result["parent"] == str(tmp_path.parent)
    hidden = browse_workspace_directories(str(tmp_path), default_workspace=tmp_path, show_hidden=True, query="HID")
    assert hidden["entries"] == [{"name": ".hidden", "path": str(tmp_path / ".hidden")}]


@pytest.mark.skipif(sys.platform != "darwin", reason="Finder hidden flags are macOS metadata")
def test_directory_browser_honors_finder_hidden_flag(tmp_path: Path) -> None:
    hidden = tmp_path / "Finder hidden"
    hidden.mkdir()
    os.chflags(hidden, stat.UF_HIDDEN)
    visible = browse_workspace_directories(str(tmp_path), default_workspace=tmp_path)
    assert visible["entries"] == []
    shown = browse_workspace_directories(str(tmp_path), default_workspace=tmp_path, show_hidden=True)
    assert shown["entries"] == [{"name": hidden.name, "path": str(hidden)}]


def test_directory_filter_reaches_folders_beyond_display_limit(tmp_path: Path) -> None:
    for index in range(501):
        (tmp_path / f"project-{index:03}").mkdir()
    result = browse_workspace_directories(str(tmp_path), default_workspace=tmp_path)
    assert len(result["entries"]) == 500
    assert result["truncated"] is True
    filtered = browse_workspace_directories(str(tmp_path), default_workspace=tmp_path, query="500")
    assert filtered["entries"] == [{"name": "project-500", "path": str(tmp_path / "project-500")}]
    assert filtered["truncated"] is False


@pytest.mark.parametrize("path", ["relative/project", "invalid\0path"])
def test_directory_browser_rejects_invalid_user_paths(tmp_path: Path, path: str) -> None:
    with pytest.raises(WorkspaceScopeError):
        browse_workspace_directories(path, default_workspace=tmp_path)


def test_partial_address_lists_matching_parent_folders_and_exact_address_lists_children(tmp_path: Path) -> None:
    for name in ("workspace", "workspace-two", "other"):
        (tmp_path / name).mkdir()
    (tmp_path / "workspace" / "src").mkdir()
    (tmp_path / "worksp-file").write_text("not a folder")
    partial = browse_workspace_directories(str(tmp_path / "worksp"), default_workspace=tmp_path, allow_partial=True)
    assert partial["path"] == str(tmp_path)
    assert partial["partial"] is True
    assert [entry["name"] for entry in partial["entries"]] == ["workspace", "workspace-two"]
    exact = browse_workspace_directories(str(tmp_path / "workspace"), default_workspace=tmp_path, allow_partial=True)
    assert exact["partial"] is False
    assert exact["entries"] == [{"name": "src", "path": str(tmp_path / "workspace" / "src")}]
    missing = browse_workspace_directories(str(tmp_path / "missing"), default_workspace=tmp_path, allow_partial=True)
    assert missing["partial"] is True
    assert missing["entries"] == []
    with pytest.raises(WorkspaceScopeError):
        browse_workspace_directories(str(tmp_path / "worksp"), default_workspace=tmp_path)


def test_partial_address_matches_before_display_limit_and_explicit_hidden_prefix(tmp_path: Path) -> None:
    for index in range(501):
        (tmp_path / f"a-workspace-{index:03}").mkdir()
    (tmp_path / "workspace").mkdir()
    (tmp_path / ".private").mkdir()
    result = browse_workspace_directories(str(tmp_path / "worksp"), default_workspace=tmp_path, allow_partial=True)
    assert result["entries"] == [{"name": "workspace", "path": str(tmp_path / "workspace")}]
    assert result["truncated"] is False
    hidden = browse_workspace_directories(str(tmp_path / ".priv"), default_workspace=tmp_path, allow_partial=True)
    assert hidden["entries"] == [{"name": ".private", "path": str(tmp_path / ".private")}]
