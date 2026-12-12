from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from nanobot.security.workspace_policy import (
    WorkspaceBoundaryError,
    is_path_within,
    resolve_allowed_path,
)


def _make_directory_link(link: Path, target: Path) -> None:
    if os.name == "nt":
        completed = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True,
            text=True,
            check=False,
        )
        if completed.returncode != 0:
            pytest.skip(completed.stderr.strip() or completed.stdout.strip())
        return

    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"symlink creation is unavailable: {exc}")


def test_resolve_allowed_path_accepts_workspace_relative_path(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    target = workspace / "src" / "main.py"
    target.parent.mkdir()
    target.write_text("print('ok')", encoding="utf-8")

    resolved = resolve_allowed_path("src/main.py", workspace=workspace, allowed_root=workspace)

    assert resolved == target.resolve()


def test_resolve_allowed_path_blocks_parent_traversal(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret", encoding="utf-8")

    with pytest.raises(WorkspaceBoundaryError, match="outside allowed directory"):
        resolve_allowed_path("../secret.txt", workspace=workspace, allowed_root=workspace)


def test_resolve_allowed_path_blocks_traversal_shapes(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret", encoding="utf-8")

    traversal_shapes: list[str | Path] = [
        "../secret.txt",
        "src/../../secret.txt",
        Path("..") / "secret.txt",
        workspace / "src" / ".." / ".." / "secret.txt",
    ]
    if os.name == "nt":
        traversal_shapes.append("src\\..\\..\\secret.txt")

    for candidate in traversal_shapes:
        with pytest.raises(WorkspaceBoundaryError, match="outside allowed directory"):
            resolve_allowed_path(candidate, workspace=workspace, allowed_root=workspace)


def test_resolve_allowed_path_blocks_prefix_sibling(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    sibling = tmp_path / "workspace-other"
    sibling.mkdir()
    secret = sibling / "secret.txt"
    secret.write_text("secret", encoding="utf-8")

    with pytest.raises(WorkspaceBoundaryError, match="outside allowed directory"):
        resolve_allowed_path(secret, workspace=workspace, allowed_root=workspace)


def test_resolve_allowed_path_blocks_symlink_escape(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.txt"
    secret.write_text("secret", encoding="utf-8")
    link = workspace / "linked-secret.txt"
    try:
        link.symlink_to(secret)
    except OSError as exc:
        pytest.skip(f"symlink creation is unavailable: {exc}")

    assert not is_path_within(link, workspace)
    with pytest.raises(WorkspaceBoundaryError):
        resolve_allowed_path("linked-secret.txt", workspace=workspace, allowed_root=workspace)


def test_resolve_allowed_path_allows_extra_root(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    media = tmp_path / "media"
    media.mkdir()
    image = media / "image.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")

    resolved = resolve_allowed_path(
        image,
        workspace=workspace,
        allowed_root=workspace,
        extra_allowed_roots=[media],
    )

    assert resolved == image.resolve()


def test_resolve_allowed_path_allows_extra_file_only_exactly(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    allowed = outside / "allowed.txt"

    resolved = resolve_allowed_path(
        allowed,
        workspace=workspace,
        allowed_root=workspace,
        extra_allowed_files=[allowed],
    )

    assert resolved == allowed.resolve()
    with pytest.raises(WorkspaceBoundaryError, match="outside allowed directory"):
        resolve_allowed_path(
            allowed / "child.txt",
            workspace=workspace,
            allowed_root=workspace,
            extra_allowed_files=[allowed],
        )


def test_resolve_allowed_path_extra_file_blocks_link_escape(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    outside_target = outside / "MEMORY.md"
    outside_target.write_text("secret", encoding="utf-8")

    memory_link = workspace / "memory"
    _make_directory_link(memory_link, outside)
    logical_allowed = memory_link / "MEMORY.md"

    with pytest.raises(WorkspaceBoundaryError, match="outside allowed directory"):
        resolve_allowed_path(
            "memory/MEMORY.md",
            workspace=workspace,
            allowed_root=workspace / "skills",
            extra_allowed_files=[logical_allowed],
        )


def test_require_link_free_and_confined_io_handle_links_and_linked_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import stat
    from types import SimpleNamespace

    from nanobot.security.workspace_policy import (
        append_confined_text,
        read_confined_text,
        require_link_free_within,
        write_confined_text,
    )

    # Linked workspace root itself is preserved; normal files inside it succeed.
    real_ws = tmp_path / "real_ws"
    real_ws.mkdir()
    linked_ws = tmp_path / "linked_ws"
    _make_directory_link(linked_ws, real_ws)
    outside = tmp_path / "outside"
    outside.mkdir()
    outside_file = outside / "secret.txt"
    outside_file.write_text("secret", encoding="utf-8")

    try:
        write_confined_text(linked_ws / "memory" / "note.txt", linked_ws, "hello\n", create_parents=True)
        append_confined_text(linked_ws / "memory" / "note.txt", linked_ws, "world\n")
        assert read_confined_text(linked_ws / "memory" / "note.txt", linked_ws) == "hello\nworld\n"

        # Directory link inside workspace is rejected for both reads and writes.
        skills_link = real_ws / "skills"
        _make_directory_link(skills_link, outside)
        try:
            with pytest.raises(WorkspaceBoundaryError):
                require_link_free_within(linked_ws / "skills", linked_ws)
            with pytest.raises(WorkspaceBoundaryError):
                read_confined_text(linked_ws / "skills" / "secret.txt", linked_ws)
            with pytest.raises(WorkspaceBoundaryError):
                write_confined_text(linked_ws / "skills" / "secret.txt", linked_ws, "pwned")
            assert outside_file.read_text(encoding="utf-8") == "secret"
        finally:
            if os.name == "nt":
                skills_link.rmdir()
            else:
                skills_link.unlink()

        # File-level S_ISLNK entry (including dangling) is rejected by lstat check on every platform.
        fake_link = (real_ws / "SOUL.md").resolve()
        orig_lstat = Path.lstat

        def fake_lstat(self: Path):
            if self == fake_link:
                return SimpleNamespace(st_mode=stat.S_IFLNK | 0o777, st_file_attributes=0)
            return orig_lstat(self)

        monkeypatch.setattr(Path, "lstat", fake_lstat)
        with pytest.raises(WorkspaceBoundaryError):
            require_link_free_within(real_ws / "SOUL.md", real_ws, allow_missing=True)
        with pytest.raises(WorkspaceBoundaryError):
            write_confined_text(real_ws / "SOUL.md", real_ws, "nope")
    finally:
        if os.name == "nt":
            linked_ws.rmdir()
        else:
            linked_ws.unlink()
