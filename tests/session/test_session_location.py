from __future__ import annotations

import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path

import pytest

from nanobot.config.loader import load_config
from nanobot.session.jsonl_migration import WORKSPACE_BACKUP_DIR
from nanobot.session.location import SessionLocation
from nanobot.session.manager import SessionManager


def _write_legacy_session(
    old_dir: Path,
    key: str,
    content: str,
    *,
    updated_at: str = "2026-01-01T00:00:00",
) -> Path:
    """Write a valid session file in the legacy in-workspace location."""
    old_dir.mkdir(parents=True, exist_ok=True)
    path = old_dir / f"{SessionLocation.storage_key(key)}.jsonl"
    path.write_text(
        json.dumps(
            {
                "_type": "metadata",
                "key": key,
                "created_at": "2026-01-01T00:00:00",
                "updated_at": updated_at,
                "metadata": {},
                "last_consolidated": 0,
            }
        )
        + "\n"
        + json.dumps({"role": "user", "content": content})
        + "\n",
        encoding="utf-8",
    )
    return path


def test_session_storage_isolation_and_config_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Stored outside workspace with workspace-id marker and reloadable messages.
    workspace = tmp_path / "outside" / "workspace"
    manager = SessionManager(workspace=workspace)
    session = manager.get_or_create("telegram:1")
    session.add_message("user", "hello")
    manager.save(session)

    workspace_sessions = workspace / "sessions"
    assert not workspace_sessions.exists() or not any(workspace_sessions.glob("*.jsonl"))
    marker = manager.sessions_dir / ".workspace"
    assert marker.read_text(encoding="utf-8").strip() == str(workspace.resolve())
    workspace_id = (workspace / ".nanobot" / "workspace-id").read_text(encoding="utf-8").strip()
    assert manager.sessions_dir.name == workspace_id
    assert manager.sessions_dir.parent.name == "sessions"
    reloaded = SessionManager(workspace=workspace).get_or_create("telegram:1")
    assert reloaded.messages[-1]["content"] == "hello"

    # Workspace identity marker and files contain no session content.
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

    # Different workspaces are isolated.
    workspace_a = tmp_path / "iso" / "ws_a"
    workspace_b = tmp_path / "iso" / "ws_b"
    manager_a = SessionManager(workspace=workspace_a)
    session_a = manager_a.get_or_create("telegram:1")
    session_a.add_message("user", "secret-for-a")
    manager_a.save(session_a)
    assert manager_a.sessions_dir != SessionManager(workspace=workspace_b).sessions_dir
    assert SessionManager(workspace=workspace_b).get_or_create("telegram:1").messages == []

    # Sessions follow active custom config data root without touching default HOME.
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

    # Session root inside workspace fails closed.
    bad_ws = tmp_path / "fail_closed" / "workspace"
    with pytest.raises(RuntimeError, match="must be outside the agent workspace"):
        SessionManager(workspace=bad_ws, sessions_root=bad_ws / "sessions")


def test_workspace_lifecycle_move_cleanup_and_copy(tmp_path: Path) -> None:
    # Moving workspace preserves session identity and updates .workspace pointer.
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

    # Deleting .nanobot marker recovers existing session store and recreates marker.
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

    # Copying workspace allocates an isolated session identity.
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


def test_migration_rejects_symlinks_in_source_file_dir_and_backup(tmp_path, create_symlink):
    # Symlinked session file inside legacy sessions directory.
    case_file = tmp_path / "symlink_file"
    ws_file = case_file / "workspace"
    path = _write_legacy_session(ws_file / "sessions", "cli:test", "original")
    target = case_file / "outside.jsonl"
    path.rename(target)
    create_symlink(path, target)
    with pytest.raises(RuntimeError, match="migration failed"):
        SessionManager(ws_file)
    assert "original" in target.read_text()

    # Symlinked legacy sessions source directory.
    case_dir = tmp_path / "symlink_dir"
    ws_dir = case_dir / "workspace"
    ws_dir.mkdir(parents=True)
    outside_dir = case_dir / "outside"
    outside_dir.mkdir()
    create_symlink(ws_dir / "sessions", outside_dir, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        SessionManager(ws_dir)

    # Symlinked backup directory rejects migration until removed, then succeeds.
    case_backup = tmp_path / "symlink_backup"
    ws_backup = case_backup / "workspace"
    root = case_backup / "root"
    source = _write_legacy_session(ws_backup / "sessions", "cli:test", "original")
    original = source.read_bytes()
    location = SessionLocation(ws_backup, sessions_root=root)
    outside_backup = case_backup / "outside"
    outside_backup.mkdir()
    backup = location.sessions_dir / WORKSPACE_BACKUP_DIR
    create_symlink(backup, outside_backup, target_is_directory=True)

    with pytest.raises(RuntimeError, match="Could not move legacy sessions"):
        SessionManager(ws_backup, sessions_root=root)
    assert source.read_bytes() == original
    assert list(outside_backup.iterdir()) == []
    backup.unlink()
    manager = SessionManager(ws_backup, sessions_root=root)
    assert not source.exists()
    assert (manager.sessions_dir / WORKSPACE_BACKUP_DIR / source.name).read_bytes() == original
