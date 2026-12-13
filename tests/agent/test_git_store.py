import os
from unittest.mock import patch

import pytest

from nanobot.utils.gitstore import CommitInfo, GitStore, GitStoreError

TRACKED = ["SOUL.md", "USER.md", "memory/MEMORY.md"]


@pytest.fixture
def git(tmp_path):
    """Uninitialized GitStore."""
    return GitStore(tmp_path, tracked_files=TRACKED)


@pytest.fixture
def git_ready(git):
    """Initialized GitStore with one initial commit."""
    git.init()
    return git


class TestInit:
    def test_init_lifecycle_idempotency_and_failure(self, tmp_path):
        # Uninitialized defaults, init creation, gitignore, tracked files, initial commit, idempotency
        repo_dir = tmp_path / "repo"
        repo_dir.mkdir()
        gs = GitStore(repo_dir, tracked_files=TRACKED)
        assert not gs.is_initialized()
        assert not (repo_dir / ".git").is_dir()

        assert gs.init()
        assert (repo_dir / ".git").is_dir()
        assert not gs.init()

        gi = repo_dir / ".gitignore"
        assert gi.exists()
        content = gi.read_text(encoding="utf-8")
        for f in TRACKED:
            assert f"!{f}" in content
            assert (repo_dir / f).exists()

        commits = gs.log()
        assert len(commits) == 1
        assert "init" in commits[0].message

        # Explicit failure when dulwich init fails
        fail_dir = tmp_path / "fail"
        fail_dir.mkdir()
        gs_fail = GitStore(fail_dir, tracked_files=TRACKED)
        with patch("dulwich.porcelain.init", side_effect=OSError("cannot initialize")):
            with pytest.raises(GitStoreError, match="init failed"):
                gs_fail.init()


class TestBuildGitignore:
    def test_subdirectory_and_root_level_entries(self, git, tmp_path):
        content = git._build_gitignore()
        assert "!memory/\n" in content
        for f in TRACKED:
            assert f"!{f}\n" in content
        assert content.startswith("/*\n")

        gs = GitStore(tmp_path, tracked_files=["a.md", "b.md"])
        root_content = gs._build_gitignore()
        assert "!a.md\n" in root_content
        assert "!b.md\n" in root_content
        dir_lines = [
            line
            for line in root_content.split("\n")
            if line.startswith("!") and line.endswith("/")
        ]
        assert dir_lines == []


class TestAutoCommit:
    @pytest.mark.parametrize("staged_path", ["draft.txt", "SOUL.md"])
    def test_auto_commit_preserves_user_index(self, tmp_path, git, staged_path):
        from dulwich import porcelain

        porcelain.init(str(tmp_path)).close()
        soul = tmp_path / "SOUL.md"
        soul.write_text("initial")
        assert git.auto_commit("initial")
        draft = tmp_path / staged_path
        draft.write_text("user draft")
        porcelain.add(str(tmp_path), paths=[str(draft)])
        index = tmp_path / ".git" / "index"
        staged = index.read_bytes()
        soul.write_text("dream update")

        assert git.auto_commit("dream: update") is None
        assert index.read_bytes() == staged
        assert len(git.log()) == 1

    def test_auto_commit_noop_and_change_logging(self, tmp_path):
        uninit = GitStore(tmp_path / "uninit", tracked_files=TRACKED)
        assert uninit.auto_commit("test") is None

        repo_dir = tmp_path / "repo"
        repo_dir.mkdir()
        gs = GitStore(repo_dir, tracked_files=TRACKED)
        gs.init()

        # No-op calls return None and do not create empty commits
        assert gs.auto_commit("no change") is None
        assert gs.auto_commit("nothing 1") is None
        assert gs.auto_commit("nothing 2") is None
        assert len(gs.log()) == 1

        # File change commits with 8-char sha and appears at top of log
        (repo_dir / "SOUL.md").write_text("updated", encoding="utf-8")
        sha = gs.auto_commit("update soul")
        assert sha is not None
        assert len(sha) == 8
        commits = gs.log()
        assert len(commits) == 2
        assert commits[0].sha == sha

    def test_auto_commit_same_mtime_rewrite_and_status_failure(self, git_ready):
        path = git_ready._workspace / "SOUL.md"
        path.write_text("v1", encoding="utf-8")
        git_ready.auto_commit("v1")
        previous_stat = path.stat()

        path.write_text("v2", encoding="utf-8")
        os.utime(path, ns=(previous_stat.st_atime_ns, previous_stat.st_mtime_ns))

        assert git_ready.auto_commit("v2") is not None
        assert [commit.message for commit in git_ready.log()[:2]] == ["v2", "v1"]

        with patch("dulwich.porcelain.status", side_effect=OSError("broken index")):
            with pytest.raises(GitStoreError, match="auto-commit failed"):
                git_ready.auto_commit("update")


class TestLog:
    def test_log_ordering_fields_limits_and_prefix_filtering(self, tmp_path):
        uninit = GitStore(tmp_path / "uninit", tracked_files=TRACKED)
        assert uninit.log() == []

        # CommitInfo fields, newest-first order, and max_entries
        repo_dir = tmp_path / "order"
        repo_dir.mkdir()
        gs = GitStore(repo_dir, tracked_files=TRACKED)
        gs.init()
        init_commit = gs.log()[0]
        assert isinstance(init_commit, CommitInfo)
        assert len(init_commit.sha) == 8
        assert init_commit.timestamp
        assert init_commit.message

        for i in range(3):
            (repo_dir / "SOUL.md").write_text(f"v{i}", encoding="utf-8")
            gs.auto_commit(f"commit {i}")
        commits = gs.log()
        assert len(commits) == 4
        assert "commit 2" in commits[0].message
        assert "init" in commits[-1].message

        for i in range(3, 10):
            (repo_dir / "SOUL.md").write_text(f"v{i}", encoding="utf-8")
            gs.auto_commit(f"c{i}")
        assert len(gs.log(max_entries=3)) == 3

        # message_prefix skips unrelated commits before applying max_entries
        prefix_dir = tmp_path / "prefix"
        prefix_dir.mkdir()
        gs_prefix = GitStore(prefix_dir, tracked_files=TRACKED)
        gs_prefix.init()
        messages = ["dream: older", "backup: first", "dream: latest", "backup: newest"]
        for i, message in enumerate(messages):
            (prefix_dir / "SOUL.md").write_text(f"v{i}", encoding="utf-8")
            gs_prefix.auto_commit(message)

        filtered = gs_prefix.log(max_entries=2, message_prefix="dream:")
        assert [commit.message for commit in filtered] == ["dream: latest", "dream: older"]


class TestDiffCommits:
    def test_diff_commits_uninitialized_valid_and_invalid_shas(self, tmp_path):
        uninit = GitStore(tmp_path / "uninit", tracked_files=TRACKED)
        assert uninit.diff_commits("a", "b") == ""

        repo_dir = tmp_path / "repo"
        repo_dir.mkdir()
        gs = GitStore(repo_dir, tracked_files=TRACKED)
        gs.init()
        (repo_dir / "SOUL.md").write_text("original", encoding="utf-8")
        gs.auto_commit("v1")
        (repo_dir / "SOUL.md").write_text("modified", encoding="utf-8")
        gs.auto_commit("v2")

        commits = gs.log()
        diff = gs.diff_commits(commits[1].sha, commits[0].sha)
        assert "modified" in diff
        assert gs.diff_commits("deadbeef", "cafebabe") == ""


class TestShowCommitDiff:
    def test_show_commit_diff_valid_root_unknown_and_prefix_window(self, tmp_path):
        repo_dir = tmp_path / "basic"
        repo_dir.mkdir()
        gs = GitStore(repo_dir, tracked_files=TRACKED)
        gs.init()

        # Root commit has empty diff; unknown sha returns None
        init_sha = gs.log()[-1].sha
        root_result = gs.show_commit_diff(init_sha)
        assert root_result is not None
        assert root_result[1] == ""
        assert gs.show_commit_diff("deadbeef") is None

        # Regular commit returns commit metadata with diff
        (repo_dir / "SOUL.md").write_text("content", encoding="utf-8")
        sha = gs.auto_commit("add content")
        result = gs.show_commit_diff(sha)
        assert result is not None
        commit, diff = result
        assert commit.sha == sha
        assert "content" in diff

        # message_prefix finds commit beyond unrelated history window
        prefix_dir = tmp_path / "prefix_window"
        prefix_dir.mkdir()
        gs_prefix = GitStore(prefix_dir, tracked_files=TRACKED)
        gs_prefix.init()
        (prefix_dir / "SOUL.md").write_text("dream content", encoding="utf-8")
        dream_sha = gs_prefix.auto_commit("dream: latest")
        for i in range(20):
            (prefix_dir / "SOUL.md").write_text(f"backup {i}", encoding="utf-8")
            gs_prefix.auto_commit(f"backup: {i}")

        found = gs_prefix.show_commit_diff(
            dream_sha,
            max_entries=1,
            message_prefix="dream:",
        )
        assert found is not None
        commit, diff = found
        assert commit.sha == dream_sha
        assert "dream content" in diff


class TestCommitInfoFormat:
    def test_format_with_diff_without_diff_and_empty_message(self):
        with_diff = CommitInfo(
            sha="abcd1234", message="test commit\nsecond line", timestamp="2026-04-02 12:00",
        )
        result = with_diff.format(diff="some diff")
        assert "test commit" in result
        assert "`abcd1234`" in result
        assert "some diff" in result

        without_diff = CommitInfo(sha="abcd1234", message="test", timestamp="2026-04-02 12:00")
        assert "(no file changes)" in without_diff.format()

        empty_msg = CommitInfo(sha="abcd1234", message="", timestamp="2026-04-02 12:00")
        empty_result = empty_msg.format()
        assert "(no message)" in empty_result
        assert "`abcd1234`" in empty_result
        assert empty_msg.subject() == "(no message)"


class TestRevert:
    def test_revert_uninitialized_invalid_root_and_undo(self, tmp_path):
        uninit = GitStore(tmp_path / "uninit", tracked_files=TRACKED)
        assert uninit.revert("abc") is None

        repo_dir = tmp_path / "repo"
        repo_dir.mkdir()
        gs = GitStore(repo_dir, tracked_files=TRACKED)
        gs.init()

        commits = gs.log()
        assert len(commits) == 1
        assert gs.revert(commits[0].sha) is None
        assert gs.revert("deadbeef") is None

        (repo_dir / "SOUL.md").write_text("v2 content", encoding="utf-8")
        gs.auto_commit("v2")
        new_sha = gs.revert(gs.log()[0].sha)
        assert new_sha is not None
        assert (repo_dir / "SOUL.md").read_text(encoding="utf-8") == ""

    def test_message_prefix_rejects_unrelated_commit_without_changing_files(self, git_ready):
        ws = git_ready._workspace
        (ws / "SOUL.md").write_text("dream v1", encoding="utf-8")
        git_ready.auto_commit("dream: v1")
        (ws / "SOUL.md").write_text("backup state", encoding="utf-8")
        backup_sha = git_ready.auto_commit("backup: workspace")
        (ws / "SOUL.md").write_text("dream v2", encoding="utf-8")
        latest_sha = git_ready.auto_commit("dream: v2")

        assert git_ready.revert(backup_sha, message_prefix="dream:") is None
        assert (ws / "SOUL.md").read_text(encoding="utf-8") == "dream v2"
        assert git_ready.log()[0].sha == latest_sha


class TestMemoryStoreGitProperty:
    def test_git_property_exposes_cached_gitstore(self, tmp_path):
        from nanobot.agent.memory import MemoryStore

        store = MemoryStore(tmp_path)
        assert isinstance(store.git, GitStore)
        assert store.git is store._git
