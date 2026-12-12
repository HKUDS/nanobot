import os
import shutil
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from nanobot.utils.gitstore import GitStore, GitStoreError


def _git_output(workspace, *args):
    return subprocess.run(
        ["git", "-C", str(workspace), *args],
        capture_output=True, text=True, check=True,
    ).stdout.strip()


def _write_page(workspace, relative, content):
    path = workspace / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def _try_make_link(link, target, *, junction=False) -> str | None:
    if junction:
        if os.name != "nt":
            return "junctions are Windows-only"
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True, text=True, check=True,
        )
        return None
    try:
        link.symlink_to(target, target_is_directory=target.is_dir())
    except OSError as exc:
        return f"symlinks unavailable: {exc}"
    return None


def _make_link(link, target):
    reason = _try_make_link(link, target)
    if reason is not None:
        pytest.skip(reason)


class TestSummarizeWorkingTree:

    def test_summarize_working_tree_and_commit_id_encoding(self, tmp_path):
        # Subcase 1: uninitialized repository returns empty summary
        uninit_dir = tmp_path / "uninitialized"
        uninit_dir.mkdir()
        assert GitStore(uninit_dir, tracked_files=["MEMORY.md"]).summarize_working_tree(["MEMORY.md"]) == ""

        # Subcase 2: clean, real change, path filtering, short SHA encoding, deletion
        repo_dir = tmp_path / "lifecycle"
        repo_dir.mkdir()
        git = GitStore(repo_dir, tracked_files=["MEMORY.md", "SOUL.md"])
        git.init()
        assert git.summarize_working_tree(["MEMORY.md", "SOUL.md"]) == ""

        (repo_dir / "MEMORY.md").write_text("# Memory\n- new fact\n", encoding="utf-8")
        summary = git.summarize_working_tree(["MEMORY.md"])
        assert "MEMORY.md: +2 -0" in summary
        assert "new fact" in summary
        assert "1 file changed, 2 insertions(+), 0 deletions(-)" in summary
        assert git.summarize_working_tree(["SOUL.md"]) == ""

        sha = git.auto_commit("memory update")
        expected = _git_output(repo_dir, "log", "-1", "--format=%h", "--abbrev=8")
        assert sha == expected

        (repo_dir / "MEMORY.md").unlink()
        deleted_summary = git.summarize_working_tree(["MEMORY.md"])
        assert deleted_summary
        assert "deletion" in deleted_summary

        # Subcase 3: non-UTF-8 file marked binary without replacement chars
        binary_dir = tmp_path / "binary"
        binary_dir.mkdir()
        binary_git = GitStore(binary_dir, tracked_files=["MEMORY.md", "SOUL.md"])
        binary_git.init()
        (binary_dir / "MEMORY.md").write_bytes(b"\x89PNG\r\n\x1a\n\xff\xfe\x00\x01")
        binary_summary = binary_git.summarize_working_tree(["MEMORY.md"])
        assert "MEMORY.md: binary or non-UTF-8 file changed" in binary_summary
        assert "\ufffd" not in binary_summary


class TestNestedRepoProtection:
    """Regression tests for GitHub issue #2980: nested repo protection."""

    def test_init_refuses_inside_existing_git_repo_and_worktree(self, tmp_path):
        # Subcase 1: refuses inside directory containing parent .git directory
        project = tmp_path / "project"
        project.mkdir()
        (project / ".git").mkdir()
        nested_workspace = project / "workspace"
        nested_workspace.mkdir()
        assert GitStore(nested_workspace, tracked_files=["MEMORY.md"]).init() is False
        assert not (nested_workspace / ".git").is_dir()

        # Subcase 2: refuses inside a git worktree where .git is a file
        wt_root = tmp_path / "wt_case"
        wt_root.mkdir()
        repo = wt_root / "repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        (repo / "README.md").write_text("x\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "README.md"], check=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(repo),
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-q",
                "-m",
                "init",
            ],
            check=True,
        )
        subprocess.run(["git", "-C", str(repo), "branch", "wt-branch"], check=True)

        worktree = wt_root / "worktree"
        subprocess.run(
            ["git", "-C", str(repo), "worktree", "add", "-q", str(worktree), "wt-branch"],
            check=True,
        )
        assert (worktree / ".git").is_file()

        wt_workspace = worktree / "workspace"
        wt_workspace.mkdir()
        assert GitStore(wt_workspace, tracked_files=["MEMORY.md"]).init() is False
        assert not (wt_workspace / ".git").exists()

    def test_init_gitignore_handling_and_absolute_staging_paths(self, tmp_path, monkeypatch):
        from dulwich import porcelain

        # Subcase 1: no existing .gitignore creates new one with exact lines
        fresh_ws = tmp_path / "no_gitignore"
        fresh_ws.mkdir()
        assert GitStore(fresh_ws, tracked_files=["MEMORY.md"]).init() is True
        assert (fresh_ws / ".git").is_dir()
        assert (fresh_ws / ".gitignore").read_text(encoding="utf-8").splitlines() == [
            "/*", "!MEMORY.md", "!.gitignore",
        ]

        # Subcase 2: preserves existing .gitignore entries
        preserve_ws = tmp_path / "existing_gitignore"
        preserve_ws.mkdir()
        (preserve_ws / ".gitignore").write_text("*.pyc\n__pycache__/\n", encoding="utf-8")
        assert GitStore(preserve_ws, tracked_files=["MEMORY.md"]).init() is True
        preserved = (preserve_ws / ".gitignore").read_text(encoding="utf-8")
        assert "*.pyc" in preserved
        assert "__pycache__/" in preserved
        assert "!MEMORY.md" in preserved
        assert "!.gitignore" in preserved

        # Subcase 3: idempotent merge avoids duplicate rules
        idemp_ws = tmp_path / "idempotent_gitignore"
        idemp_ws.mkdir()
        (idemp_ws / ".gitignore").write_text("*.pyc\n/*\n!MEMORY.md\n", encoding="utf-8")
        assert GitStore(idemp_ws, tracked_files=["MEMORY.md"]).init() is True
        merged = (idemp_ws / ".gitignore").read_text(encoding="utf-8")
        merged_lines = merged.splitlines()
        assert merged_lines.count("/*") == 1
        assert merged_lines.count("!MEMORY.md") == 1
        assert "*.pyc" in merged
        assert "!.gitignore" in merged

        # Subcase 4: staging paths are absolute from workspace even when cwd differs
        abs_root = tmp_path / "abs_staging"
        abs_root.mkdir()
        abs_ws = abs_root / "workspace"
        abs_ws.mkdir()
        with monkeypatch.context() as mp:
            mp.chdir(abs_root)
            git = GitStore(abs_ws, tracked_files=["MEMORY.md"])
            with patch.object(porcelain, "add", wraps=porcelain.add) as mock_add:
                assert git.init() is True
                assert len(git.log()) == 1

                (abs_ws / "MEMORY.md").write_text("updated\n", encoding="utf-8")
                assert git.auto_commit("update memory") is not None
                assert len(git.log()) == 2

        assert len(mock_add.call_args_list) == 2
        for call in mock_add.call_args_list:
            staging_paths = [Path(path) for path in call.kwargs["paths"]]
            assert all(path.is_absolute() for path in staging_paths)
            assert all(path.is_relative_to(abs_ws) for path in staging_paths)


class TestTrackedDirectories:

    def test_tracked_directories_audit_deletion_revert_and_legacy_compat(self, tmp_path):
        # Subcase 1: wiki changes are audited and restore the selected parent
        audit_dir = tmp_path / "audit_revert"
        audit_dir.mkdir()
        git = GitStore(audit_dir, tracked_files=["SOUL.md"], tracked_dirs=["memory/wiki"])
        topic = _write_page(audit_dir, "memory/wiki/nested/topic.md", "original topic\n")
        empty = _write_page(audit_dir, "memory/wiki/obsolete.md", "")
        renamed = _write_page(audit_dir, "memory/wiki/old.md", "same content\n")
        journal = _write_page(audit_dir, "memory/history.jsonl", "synthetic journal\n")
        sibling = _write_page(audit_dir, "memory/wiki-other/private.md", "not a wiki page\n")
        assert git.init()
        before = _git_output(audit_dir, "rev-parse", "HEAD")

        topic.write_text("updated topic\n", encoding="utf-8")
        empty.unlink()
        renamed_to = renamed.rename(renamed.with_name("new.md"))
        added = _write_page(audit_dir, "memory/wiki/deep/page.md", "")
        summary = git.summarize_working_tree([], directories=["memory/wiki"])
        assert "memory/wiki/nested/topic.md: +1 -1" in summary
        assert "memory/wiki/obsolete.md: +0 -0" in summary
        assert "memory/wiki/deep/page.md: +0 -0" in summary
        assert "memory/wiki/old.md" in summary and "memory/wiki/new.md" in summary
        selected = git.auto_commit("dream: update wiki")
        assert selected
        assert _git_output(audit_dir, "ls-tree", "-r", "--name-only", "HEAD").splitlines() == [
            ".gitignore", "SOUL.md", "memory/wiki/deep/page.md", "memory/wiki/nested/topic.md", "memory/wiki/new.md",
        ]
        assert _git_output(audit_dir, "check-ignore", "memory/history.jsonl") == "memory/history.jsonl"

        later = _write_page(audit_dir, "memory/wiki/later.md", "later committed page\n")
        assert git.auto_commit("dream: later")
        assert git.revert(selected)
        assert _git_output(audit_dir, "diff", "--exit-code", before, "HEAD") == ""
        assert topic.read_text(encoding="utf-8") == "original topic\n"
        assert renamed.read_text(encoding="utf-8") == "same content\n"
        assert empty.read_bytes() == b""
        assert not any(path.exists() for path in (added, renamed_to, later))
        assert journal.read_text(encoding="utf-8") == "synthetic journal\n"
        assert sibling.read_text(encoding="utf-8") == "not a wiki page\n"

        # Subcase 2: deleted directory is committed and restored with missing parents
        del_dir = tmp_path / "deleted_dir"
        del_dir.mkdir()
        wiki_git = GitStore(
            del_dir,
            tracked_files=["SOUL.md", "USER.md", "memory/MEMORY.md", "memory/.dream_cursor"],
            tracked_dirs=["memory/wiki"],
        )
        wiki_git.init()
        page = _write_page(del_dir, "memory/wiki/deep/topic.md", "nested page\n")
        _write_page(del_dir, "memory/MEMORY.md", "fixed memory\n")
        assert wiki_git.auto_commit("dream: populate") is not None
        shutil.rmtree(del_dir / "memory")

        assert "memory/wiki/deep/topic.md: +0 -1" in wiki_git.summarize_working_tree(
            [], directories=["memory/wiki"],
        )
        deleted = wiki_git.auto_commit("dream: remove directory")
        assert deleted is not None
        assert "memory/" not in _git_output(del_dir, "ls-tree", "-r", "--name-only", "HEAD")

        assert wiki_git.revert(deleted) is not None
        assert page.read_text(encoding="utf-8") == "nested page\n"
        assert (del_dir / "memory/MEMORY.md").read_text(encoding="utf-8") == "fixed memory\n"
        assert (del_dir / "memory/.dream_cursor").is_file()
        assert _git_output(del_dir, "show", "HEAD:memory/wiki/deep/topic.md") == "nested page"

        # Subcase 3: old repository and snapshots without wiki need no migration
        legacy_dir = tmp_path / "legacy"
        legacy_dir.mkdir()
        old = GitStore(legacy_dir, tracked_files=["SOUL.md"])
        old.init()
        (legacy_dir / "SOUL.md").write_text("legacy state\n", encoding="utf-8")
        legacy = old.auto_commit("dream: before wiki")
        assert legacy
        upgraded = GitStore(legacy_dir, tracked_files=["SOUL.md"], tracked_dirs=["memory/wiki"])
        new_page = _write_page(legacy_dir, "memory/wiki/nested/new.md", "first wiki\n")
        created = upgraded.auto_commit("dream: add wiki")
        assert created
        assert _git_output(legacy_dir, "show", "HEAD:memory/wiki/nested/new.md") == "first wiki"

        assert upgraded.revert(created)
        assert not new_page.exists()
        assert _git_output(legacy_dir, "diff", "--exit-code", legacy, "HEAD") == ""


class TestDirectoryBoundaries:

    def test_directory_links_and_linked_ancestor_init_fail_safely(self, tmp_path):
        executed = 0
        skip_reasons: list[str] = []

        # Subcase 1: directory links (symlink/junction x root/nested/ancestor) fail before staging, reading, or restoring
        link_cases = [
            ("symlink", "root", "history"),
            ("symlink", "nested", "outside"),
            ("symlink", "ancestor", "outside"),
            ("junction", "root", "history"),
            ("junction", "nested", "outside"),
            ("junction", "ancestor", "outside"),
        ]
        for idx, (kind, location, target_scope) in enumerate(link_cases):
            case_dir = tmp_path / f"dir_link_{idx}_{kind}_{location}_{target_scope}"
            case_dir.mkdir()
            workspace = case_dir / "workspace"
            workspace.mkdir()
            git = GitStore(workspace, tracked_files=["SOUL.md"], tracked_dirs=["memory/wiki"])
            git.init()
            _write_page(workspace, "memory/wiki/page.md", "safe page\n")
            assert git.auto_commit("dream: safe page") is not None
            (workspace / "SOUL.md").write_text("latest soul\n", encoding="utf-8")
            latest = git.auto_commit("dream: latest")
            assert latest is not None

            target = workspace / "memory" if target_scope == "history" else case_dir / "outside"
            target.mkdir(exist_ok=True)
            secret = _write_page(target, "history.jsonl", "synthetic private journal\n")
            link = {
                "root": workspace / "memory/wiki",
                "nested": workspace / "memory/wiki/escape",
                "ancestor": workspace / "memory",
            }[location]
            if link.exists():
                shutil.rmtree(link)
            reason = _try_make_link(link, target, junction=kind == "junction")
            if reason is not None:
                skip_reasons.append(reason)
                continue
            executed += 1
            try:
                with pytest.raises(GitStoreError, match="auto-commit failed"):
                    git.auto_commit("must not capture journal")
                with pytest.raises(GitStoreError, match="summary failed"):
                    git.summarize_working_tree(["SOUL.md"], directories=["memory/wiki"])
                with pytest.raises(GitStoreError, match="revert failed"):
                    git.revert(latest)
                assert git.log()[0].sha == latest, (kind, location, target_scope)
                assert (workspace / "SOUL.md").read_text(encoding="utf-8") == "latest soul\n"
                assert secret.read_text(encoding="utf-8") == "synthetic private journal\n"
                assert _git_output(workspace, "diff", "--cached", "--exit-code") == ""
            finally:
                if kind == "junction":
                    link.rmdir()
                else:
                    link.unlink()

        # Subcase 2: init rejects linked ancestor before creating fixed files
        for kind in ("symlink", "junction"):
            case_dir = tmp_path / f"init_ancestor_{kind}"
            case_dir.mkdir()
            workspace = case_dir / "workspace"
            workspace.mkdir()
            outside = case_dir / "outside"
            sentinel = _write_page(outside, "wiki/private.md", "outside page\n")
            link = workspace / "memory"
            reason = _try_make_link(link, outside, junction=kind == "junction")
            if reason is not None:
                skip_reasons.append(reason)
                continue
            executed += 1
            git = GitStore(
                workspace, tracked_files=["memory/MEMORY.md"], tracked_dirs=["memory/wiki"],
            )
            try:
                with pytest.raises(GitStoreError, match="init failed"):
                    git.init()
                assert not (workspace / ".git").exists(), kind
                assert not (outside / "MEMORY.md").exists(), kind
                assert sentinel.read_text(encoding="utf-8") == "outside page\n"
            finally:
                if kind == "junction":
                    link.rmdir()
                else:
                    link.unlink()

        if executed == 0:
            pytest.skip("; ".join(dict.fromkeys(skip_reasons)))

    def test_symlinks_in_staging_paths_and_wiki_pages(self, tmp_path):
        # Subcase 1: staging paths preserve symlinks without dereferencing
        staging_dir = tmp_path / "staging_symlink"
        staging_dir.mkdir()
        staging_ws = staging_dir / "workspace"
        staging_ws.mkdir()
        target = staging_dir / "shared-memory.md"
        target.write_text("shared\n", encoding="utf-8")
        link = staging_ws / "MEMORY.md"
        _make_link(link, target)

        staging_git = GitStore(staging_ws, tracked_files=["MEMORY.md"])
        staging_path = Path(staging_git._staging_paths("MEMORY.md")[0])
        assert staging_path == link.absolute()
        assert staging_path.is_symlink()

        # Subcase 2: page symlink does not read or overwrite its target (history and outside)
        for target_scope in ("history", "outside"):
            case_dir = tmp_path / f"page_symlink_{target_scope}"
            case_dir.mkdir()
            workspace = case_dir / "workspace"
            workspace.mkdir()
            git = GitStore(workspace, tracked_files=["SOUL.md"], tracked_dirs=["memory/wiki"])
            git.init()
            page = _write_page(workspace, "memory/wiki/page.md", "safe page\n")
            latest = git.auto_commit("dream: safe page")
            assert latest is not None
            if target_scope == "history":
                secret = _write_page(workspace, "memory/history.jsonl", "synthetic private journal\n")
            else:
                secret = _write_page(case_dir, "outside/secret.md", "synthetic outside data\n")
            original = secret.read_bytes()
            page.unlink()
            _make_link(page, secret)
            try:
                with pytest.raises(GitStoreError, match="auto-commit failed"):
                    git.auto_commit("must not capture link")
                with pytest.raises(GitStoreError, match="summary failed"):
                    git.summarize_working_tree([], directories=["memory/wiki"])
                with pytest.raises(GitStoreError, match="summary failed"):
                    git.summarize_working_tree(["memory/wiki/page.md"])
                with pytest.raises(GitStoreError, match="revert failed"):
                    git.revert(latest)
                assert secret.read_bytes() == original, target_scope
                assert git.log()[0].sha == latest, target_scope
            finally:
                page.unlink()

    def test_tracked_fixed_files_and_state_files_reject_links_on_init_summary_and_revert(self, tmp_path):
        # Subcase 1: directory link on memory/ rejects init (even without tracked_dirs),
        # summarize_working_tree (on MEMORY_CONTENT_PATHS only), and revert (on state_files).
        from nanobot.utils.gitstore import MEMORY_CONTENT_PATHS

        # 1a: init without tracked_dirs still rejects linked memory/
        init_dir = tmp_path / "init_fixed"
        init_ws = init_dir / "workspace"
        init_outside = init_dir / "outside"
        init_ws.mkdir(parents=True)
        init_outside.mkdir(parents=True)
        init_link = init_ws / "memory"
        reason = _try_make_link(init_link, init_outside, junction=(os.name == "nt"))
        if reason is not None:
            pytest.skip(reason)
        try:
            git = GitStore(init_ws, tracked_files=["memory/MEMORY.md"])
            with pytest.raises(GitStoreError, match="init failed"):
                git.init()
            assert not (init_outside / "MEMORY.md").exists()
        finally:
            if os.name == "nt":
                init_link.rmdir()
            else:
                init_link.unlink()

        # 1b: summarize_working_tree on content paths (no directories) & revert on linked memory/.dream_cursor
        case_dir = tmp_path / "memory_content_and_state"
        ws = case_dir / "workspace"
        outside = case_dir / "outside"
        ws.mkdir(parents=True)
        outside.mkdir(parents=True)
        git = GitStore.for_memory(ws)
        assert git.init()
        _write_page(ws, "SOUL.md", "v1\n")
        _write_page(ws, "memory/MEMORY.md", "mem1\n")
        _write_page(ws, "memory/.dream_cursor", "1")
        assert git.auto_commit("dream: first") is not None
        _write_page(ws, "memory/MEMORY.md", "mem2\n")
        _write_page(ws, "memory/.dream_cursor", "2")
        latest = git.auto_commit("dream: second")
        assert latest is not None

        outside_memory = _write_page(outside, "MEMORY.md", "TOP_SECRET_MEMORY\n")
        outside_cursor = _write_page(outside, ".dream_cursor", "UNTOUCHED_OUTSIDE")
        shutil.rmtree(ws / "memory")
        mem_link = ws / "memory"
        reason = _try_make_link(mem_link, outside, junction=(os.name == "nt"))
        if reason is not None:
            pytest.skip(reason)
        try:
            with pytest.raises(GitStoreError, match="summary failed"):
                git.summarize_working_tree(list(MEMORY_CONTENT_PATHS))
            with pytest.raises(GitStoreError, match="revert failed"):
                git.revert(latest)
            assert outside_memory.read_text(encoding="utf-8") == "TOP_SECRET_MEMORY\n"
            assert outside_cursor.read_text(encoding="utf-8") == "UNTOUCHED_OUTSIDE"
        finally:
            if os.name == "nt":
                mem_link.rmdir()
            else:
                mem_link.unlink()

    def test_tracked_file_symlinks_reject_init_summary_and_revert(self, tmp_path):
        from nanobot.utils.gitstore import MEMORY_CONTENT_PATHS, MEMORY_WIKI_PATH

        # File symlink on .gitignore during init
        init_dir = tmp_path / "gitignore_link"
        init_ws = init_dir / "workspace"
        init_outside = init_dir / "outside"
        init_ws.mkdir(parents=True)
        init_outside.mkdir(parents=True)
        target = init_outside / "target.txt"
        target.write_text("original", encoding="utf-8")
        _make_link(init_ws / ".gitignore", target)
        with pytest.raises(GitStoreError, match="init failed"):
            GitStore.for_memory(init_ws).init()
        assert target.read_text(encoding="utf-8") == "original"

        # File symlinks on SOUL.md (summary) and memory/.dream_cursor (revert)
        case_dir = tmp_path / "file_links"
        ws = case_dir / "workspace"
        outside = case_dir / "outside"
        ws.mkdir(parents=True)
        outside.mkdir(parents=True)
        git = GitStore.for_memory(ws)
        assert git.init()
        _write_page(ws, "SOUL.md", "v1\n")
        _write_page(ws, "memory/.dream_cursor", "1")
        assert git.auto_commit("dream: first") is not None
        _write_page(ws, "SOUL.md", "v2\n")
        _write_page(ws, "memory/.dream_cursor", "2")
        latest = git.auto_commit("dream: second")
        assert latest is not None

        secret = _write_page(outside, "secret.txt", "TOP_SECRET")
        ext_cfg = _write_page(outside, "config.json", '{"keep": true}')
        (ws / "memory" / ".dream_cursor").unlink()
        _make_link(ws / "memory" / ".dream_cursor", ext_cfg)
        with pytest.raises(GitStoreError, match="revert failed"):
            git.revert(latest)
        assert ext_cfg.read_text(encoding="utf-8") == '{"keep": true}'

        (ws / "SOUL.md").unlink()
        _make_link(ws / "SOUL.md", secret)
        with pytest.raises(GitStoreError, match="summary failed"):
            git.summarize_working_tree(list(MEMORY_CONTENT_PATHS), directories=[MEMORY_WIKI_PATH])
