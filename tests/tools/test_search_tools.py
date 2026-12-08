from __future__ import annotations

import asyncio
import errno
import json
import os
import re
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from zipfile import ZipFile

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.memory import Consolidator
from nanobot.agent.subagent import SubagentManager
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.search import FindFilesTool, GrepTool
from nanobot.agent.tools.web import WebSearchTool
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import WebSearchConfig
from nanobot.execution import files as file_execution
from nanobot.execution.files import FileSearch, WorkspaceFiles
from nanobot.providers.base import GenerationSettings
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    default_workspace_scope,
    reset_workspace_scope,
)
from nanobot.utils.document import extract_text
from nanobot.utils.llm_runtime import LLMRuntime


def _case_dir(tmp_path: Path, name: str) -> Path:
    directory = tmp_path / name
    directory.mkdir(parents=True, exist_ok=True)
    return directory


@pytest.mark.asyncio
async def test_web_search_tool_refreshes_dynamic_config_loader(monkeypatch) -> None:
    tool = WebSearchTool(
        config=WebSearchConfig(provider="brave"),
        config_loader=lambda: WebSearchConfig(provider="duckduckgo", max_results=3),
    )

    async def fake_duckduckgo(self, query: str, n: int) -> str:
        return f"{self.config.provider}:{query}:{n}"

    monkeypatch.setattr(WebSearchTool, "_search_duckduckgo", fake_duckduckgo)

    assert await tool.execute("nanobot") == "duckduckgo:nanobot:3"


@pytest.mark.asyncio
async def test_find_files_filtering_sorting_and_pagination(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Filter by query, glob, and type
    filter_dir = _case_dir(tmp_path, "filter")
    (filter_dir / "src").mkdir()
    (filter_dir / "src" / "settings_view.tsx").write_text("export {}\n", encoding="utf-8")
    (filter_dir / "src" / "settings_api.py").write_text("pass\n", encoding="utf-8")
    (filter_dir / "README.md").write_text("settings\n", encoding="utf-8")
    result = await FindFilesTool(workspace=filter_dir, allowed_dir=filter_dir).execute(
        path=".", query="settings", glob="src/**", type="ts",
    )
    assert result.splitlines() == ["src/settings_view.tsx"]

    # Include directories
    dirs_root = _case_dir(tmp_path, "include_dirs")
    (dirs_root / "src" / "settings").mkdir(parents=True)
    (dirs_root / "src" / "settings" / "index.ts").write_text("export {}\n", encoding="utf-8")
    result = await FindFilesTool(workspace=dirs_root, allowed_dir=dirs_root).execute(
        path="src", query="settings", include_dirs=True,
    )
    assert "src/settings/" in result.splitlines()
    assert "src/settings/index.ts" in result.splitlines()

    # Modified sort and pagination
    modified_dir = _case_dir(tmp_path, "modified")
    (modified_dir / "src").mkdir()
    for idx, name in enumerate(("a.py", "b.py", "c.py"), start=1):
        file_path = modified_dir / "src" / name
        file_path.write_text("pass\n", encoding="utf-8")
        os.utime(file_path, (idx, idx))
    result = await FindFilesTool(workspace=modified_dir, allowed_dir=modified_dir).execute(
        path="src", type="py", sort="modified", head_limit=1, offset=1,
    )
    assert result.splitlines()[0] == "src/b.py"
    assert "pagination: limit=1, offset=1" in result

    # Lexicographic path sort contract
    lex_dir = _case_dir(tmp_path, "lexicographic")
    (lex_dir / "a").mkdir()
    (lex_dir / "a" / "inside.txt").write_text("ok\n", encoding="utf-8")
    (lex_dir / "a+").write_text("ok\n", encoding="utf-8")
    (lex_dir / "a.py").write_text("ok\n", encoding="utf-8")
    result = await FindFilesTool(workspace=lex_dir, allowed_dir=lex_dir).execute(
        path=".", head_limit=0,
    )
    assert result.splitlines() == ["a+", "a.py", "a/inside.txt"]

    # Path limit stops after pagination lookahead
    lookahead_dir = _case_dir(tmp_path, "lookahead")
    paths = [lookahead_dir / name for name in ("a.txt", "b.txt", "c.txt")]
    for path in paths:
        path.write_text("ok\n", encoding="utf-8")
    tool = FindFilesTool(workspace=lookahead_dir, allowed_dir=lookahead_dir)
    visited: list[str] = []

    def ordered_iter_paths(_tree, *, entry_for, budget, **_kwargs):
        for path in paths:
            budget.checkpoint()
            visited.append(path.name)
            yield entry_for(path, False)

    with monkeypatch.context() as mp:
        mp.setattr(tool, "_iter_paths", ordered_iter_paths)
        result = await tool.execute(path=".", head_limit=1)

    assert result.splitlines()[0] == "a.txt"
    assert "pagination: limit=1, offset=0" in result
    assert visited == ["a.txt", "b.txt"]


@pytest.mark.asyncio
async def test_search_glob_matching_braces_and_invalid_patterns(tmp_path: Path) -> None:
    # Recursive globs matching zero or more directories
    recursive_dir = _case_dir(tmp_path, "recursive")
    for name in ["main.py", "src/api.py", "src/nested/deep/worker.py", "notes.md"]:
        path = recursive_dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("needle\n", encoding="utf-8")

    recursive_cases = [
        ("**/*.py", ["main.py", "src/api.py", "src/nested/deep/worker.py"]),
        ("**.py", ["main.py", "src/api.py", "src/nested/deep/worker.py"]),
        ("src/**/*.py", ["src/api.py", "src/nested/deep/worker.py"]),
        ("src/**", ["src/api.py", "src/nested/deep/worker.py"]),
        ("src/*.py", ["src/api.py"]),
        ("src/**/deep/*.py", ["src/nested/deep/worker.py"]),
        (r"src\**\*.py", ["src/api.py", "src/nested/deep/worker.py"]),
    ]
    find_tool = FindFilesTool(workspace=recursive_dir, allowed_dir=recursive_dir)
    grep_tool = GrepTool(workspace=recursive_dir, allowed_dir=recursive_dir)
    for glob, expected in recursive_cases:
        find_result = await find_tool.execute(path=".", glob=glob)
        assert sorted(find_result.splitlines()) == expected, f"find_files glob={glob!r}"
        grep_result = await grep_tool.execute(
            pattern="needle", path=".", glob=glob, output_mode="files_with_matches",
        )
        assert sorted(grep_result.splitlines()) == expected, f"grep glob={glob!r}"

    # Brace expansion and root-relative paths
    brace_dir = _case_dir(tmp_path, "braces")
    for name in ["webui/App.tsx", "webui/client.ts", "webui/style.css", "backup/webui/Old.tsx"]:
        target = brace_dir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("needle", encoding="utf-8")
    for tool_class in (FindFilesTool, GrepTool):
        tool = tool_class(workspace=brace_dir)
        args = {"pattern": "needle", "output_mode": "files_with_matches"} if tool_class is GrepTool else {}
        for glob in ("webui/**/*.{ts,tsx}", "webui/*.{ts,tsx}", r"webui\*.{ts,tsx}"):
            result = await tool.execute(path=".", glob=glob, **args)
            assert sorted(result.splitlines()) == ["webui/App.tsx", "webui/client.ts"], (
                f"{tool_class.__name__} glob={glob!r}"
            )
            recursive = await tool.execute(path=".", glob="**/webui/*.{ts,tsx}", **args)
            assert "backup/webui/Old.tsx" in recursive, f"{tool_class.__name__} recursive glob"

    # Invalid globs fail even in an empty directory
    empty_dir = _case_dir(tmp_path, "empty")
    for tool_class in (FindFilesTool, GrepTool):
        tool = tool_class(workspace=empty_dir)
        args = {"pattern": "needle"} if tool_class is GrepTool else {}
        for glob in ("*.{ts,tsx", "*.{ts}", "{a,b}" * 7):
            result = await tool.execute(glob=glob, **args)
            assert is_tool_error_result(result), f"{tool_class.__name__} invalid glob={glob!r}"
            assert "glob" in result


@pytest.mark.asyncio
async def test_search_skips_generated_directories_and_enforces_workspace_boundaries(
    tmp_path: Path,
) -> None:
    # Skips generated directories during traversal, allows explicit roots
    generated_dir = _case_dir(tmp_path, "generated")
    excluded = [".worktrees/other", ".worktree/other", ".nanobot/tool-results", "webui/.verify-run"]
    for name in ["src", ".agent", *excluded]:
        directory = generated_dir / name
        directory.mkdir(parents=True)
        (directory / "data.txt").write_text("needle", encoding="utf-8")
    for tool_class in (FindFilesTool, GrepTool):
        tool = tool_class(workspace=generated_dir)
        args = {"pattern": "needle", "output_mode": "files_with_matches"} if tool_class is GrepTool else {}
        result = await tool.execute(**args)
        assert sorted(result.splitlines()) == [".agent/data.txt", "src/data.txt"], tool_class.__name__
        for name in excluded:
            assert await tool.execute(path=name, **args) == f"{name}/data.txt"
            assert await tool.execute(path=f"{name}/data.txt", **args) == f"{name}/data.txt"

    # Rejects paths outside workspace for both tools
    ws_dir = _case_dir(tmp_path, "workspace_boundary")
    outside_find = tmp_path / "outside-find-files.txt"
    outside_find.write_text("secret\n", encoding="utf-8")
    outside_grep = tmp_path / "outside-search.txt"
    outside_grep.write_text("secret\n", encoding="utf-8")
    assert (await FindFilesTool(workspace=ws_dir, allowed_dir=ws_dir).execute(path=str(outside_find))).startswith("Error:")
    assert (await GrepTool(workspace=ws_dir, allowed_dir=ws_dir).execute(pattern="secret", path=str(outside_grep))).startswith("Error:")

    # Workers preserve bound workspace scope
    scope_root = _case_dir(tmp_path, "scope")
    project = scope_root / "project"
    project.mkdir()
    (project / "inside.txt").write_text("needle\n", encoding="utf-8")
    (scope_root / "outside.txt").write_text("needle\n", encoding="utf-8")
    find_scoped = FindFilesTool(workspace=scope_root, restrict_to_workspace=False)
    grep_scoped = GrepTool(workspace=scope_root, restrict_to_workspace=False)
    token = bind_workspace_scope(default_workspace_scope(project, True))
    try:
        assert await find_scoped.execute(path=".") == "inside.txt"
        assert await grep_scoped.execute(pattern="needle", output_mode="files_with_matches") == "inside.txt"
    finally:
        reset_workspace_scope(token)


@pytest.mark.asyncio
async def test_search_symlink_authorization_and_directory_replacement(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # find_files modified order uses only authorized link timestamps
    ts_case = _case_dir(tmp_path, "timestamps")
    workspace = _case_dir(ts_case, "workspace")
    for name, timestamp in (("target.txt", 20), ("z.txt", 20), ("other.txt", 10)):
        path = workspace / name
        path.write_text("ordinary\n", encoding="utf-8")
        os.utime(path, (timestamp, timestamp))
    outside = ts_case / "outside.txt"
    outside.write_text("outside\n", encoding="utf-8")
    os.utime(outside, (30, 30))
    try:
        (workspace / "alias.txt").symlink_to(workspace / "target.txt")
        (workspace / "private.txt").symlink_to(outside)
    except (NotImplementedError, OSError):
        pytest.skip("symlinks unavailable")

    find_tool = FindFilesTool(workspace=workspace, allowed_dir=workspace)
    result = await find_tool.execute(sort="modified", head_limit=0)
    assert result.splitlines() == ["alias.txt", "target.txt", "z.txt", "other.txt", "private.txt"]
    sparse = await find_tool.execute(sort="modified", glob="{alias,private}.txt", head_limit=0)
    assert sparse.splitlines() == ["alias.txt", "private.txt"]

    # grep authorizes targets of links found during traversal (native & fallback)
    for native in (True, False):
        case_root = _case_dir(tmp_path, f"grep_link_native_{native}")
        ws = _case_dir(case_root, "workspace")
        inside = ws / "a.txt"
        inside.write_text("needle allowed", encoding="utf-8")
        ext = case_root / "outside.txt"
        ext.write_text("needle outside contents", encoding="utf-8")
        (ws / "inside-link.txt").symlink_to(inside)
        (ws / "outside-link.txt").symlink_to(ext)
        with monkeypatch.context() as mp:
            if not native:
                mp.setattr(file_execution, "_supports_directory_handles", lambda: False)
            grep_res = await GrepTool(workspace=ws, allowed_dir=ws).execute(
                pattern="needle", fixed_strings=True,
            )
        assert "inside-link.txt" in grep_res, f"native={native}"
        assert "needle allowed" in grep_res, f"native={native}"
        assert "needle outside contents" not in grep_res, f"native={native}"

    # grep discards results when unpinned directory is replaced during scan
    unpinned_root = _case_dir(tmp_path, "unpinned_replace")
    unpinned_ws = _case_dir(unpinned_root, "workspace").resolve()
    directory = unpinned_ws / "src"
    directory.mkdir(parents=True)
    for name in ("a.txt", "b.txt"):
        (directory / name).write_text("needle inside\n", encoding="utf-8")
    unpinned_outside = _case_dir(unpinned_root, "outside")
    (unpinned_outside / "a.txt").write_text("needle outside\n", encoding="utf-8")
    link = unpinned_ws / "replacement"
    link.symlink_to(unpinned_outside, target_is_directory=True)
    original_check = FileSearch._check_search_directory

    @contextmanager
    def replace_after_check(tree, path):
        with original_check(tree, path):
            if path == directory:
                directory.rename(unpinned_root / "moved")
                link.rename(directory)
            yield

    with monkeypatch.context() as mp:
        mp.setattr(file_execution, "_supports_directory_handles", lambda: False)
        mp.setattr(FileSearch, "_check_search_directory", replace_after_check)
        res = await GrepTool(workspace=unpinned_ws, allowed_dir=unpinned_ws).execute(
            pattern="needle", path="src",
        )
    assert res == "Error: Search directory changed during the scan; retry the search."


@pytest.mark.skipif(os.open not in os.supports_dir_fd, reason="requires native directory handles")
@pytest.mark.asyncio
async def test_native_dir_fd_handles_directory_replacement_and_cancellation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_open = FileSearch._open_search_directory

    # 1. find_files discards timestamps when open directory is replaced
    ts_root = _case_dir(tmp_path, "find_replace")
    workspace = _case_dir(ts_root, "workspace")
    parent = workspace / "parent"
    directory = parent / "src"
    directory.mkdir(parents=True)
    for name in ("a.txt", "b.txt", "c.txt", "d.txt"):
        file = directory / name
        file.write_text("inside\n", encoding="utf-8")
        os.utime(file, (30, 30))
    stable = workspace / "stable.txt"
    stable.write_text("inside\n", encoding="utf-8")
    os.utime(stable, (20, 20))
    outside = _case_dir(ts_root, "outside")
    (outside / "src").mkdir(parents=True)
    sentinel = outside / "src" / "a.txt"
    sentinel.write_text("outside\n", encoding="utf-8")
    os.utime(sentinel, (40, 40))

    @contextmanager
    def replace_parent_after_open(tree, path):
        with original_open(tree, path) as fd:
            if path == directory:
                parent.rename(workspace / "moved")
                parent.symlink_to(outside, target_is_directory=True)
            yield fd

    with monkeypatch.context() as mp:
        mp.setattr(FileSearch, "_open_search_directory", replace_parent_after_open)
        result = await FindFilesTool(workspace=workspace, allowed_dir=workspace).execute(
            sort="modified", head_limit=0,
        )
    assert result.splitlines() == [
        "stable.txt", "parent/src/a.txt", "parent/src/b.txt", "parent/src/c.txt", "parent/src/d.txt",
    ]

    # 2. find_files modified cancellation closes directory handle
    cancel_root = _case_dir(tmp_path, "find_cancel")
    for i in range(4):
        (cancel_root / f"{i}.txt").write_text("ordinary\n", encoding="utf-8")
    opened = threading.Event()
    resume = threading.Event()
    closed = threading.Event()

    @contextmanager
    def pause_after_open(tree, path):
        fd = None
        try:
            with original_open(tree, path) as fd:
                opened.set()
                if not resume.wait(timeout=3):
                    raise TimeoutError("scan was not released")
                yield fd
        finally:
            if fd is not None:
                try:
                    os.fstat(fd)
                except OSError as exc:
                    if exc.errno == errno.EBADF:
                        closed.set()

    with monkeypatch.context() as mp:
        mp.setattr(FileSearch, "_open_search_directory", pause_after_open)
        task = asyncio.create_task(
            FindFilesTool(workspace=cancel_root, allowed_dir=cancel_root).execute(sort="modified")
        )
        try:
            assert await asyncio.to_thread(opened.wait, 2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            resume.set()
    assert await asyncio.to_thread(closed.wait, 2)

    # 3. grep discards partial results when a pinned directory moves
    grep_root = _case_dir(tmp_path, "grep_pinned")
    grep_ws = _case_dir(grep_root, "workspace").resolve()
    grep_dir = grep_ws / "src"
    grep_dir.mkdir(parents=True)
    for name in ("a.txt", "b.txt", "c.txt"):
        (grep_dir / name).write_text("needle inside\n", encoding="utf-8")
    grep_outside = _case_dir(grep_root, "outside")
    (grep_outside / "b.txt").write_text("needle outside\n", encoding="utf-8")

    @contextmanager
    def replace_grep_dir_after_open(tree, path):
        with original_open(tree, path) as fd:
            if path == grep_dir:
                grep_dir.rename(grep_root / "moved")
                grep_dir.symlink_to(grep_outside, target_is_directory=True)
            yield fd

    with monkeypatch.context() as mp:
        mp.setattr(FileSearch, "_open_search_directory", replace_grep_dir_after_open)
        # Even a page that stops early must not return the old directory's results.
        grep_res = await GrepTool(workspace=grep_ws, allowed_dir=grep_ws).execute(
            pattern="needle", head_limit=1,
        )
    assert grep_res == "Error: Search directory changed during the scan; retry the search."


@pytest.mark.asyncio
async def test_grep_exact_read_grant_cannot_expand_to_directory(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Static replacement before grep call
    static_root = _case_dir(tmp_path, "static")
    workspace = _case_dir(static_root, "workspace")
    grant = static_root / "history.jsonl"
    grant.write_text("needle history", encoding="utf-8")
    grep = GrepTool(workspace=workspace, allowed_dir=workspace, extra_read_allowed_files=[grant])
    assert "needle history" in await grep.execute(pattern="needle", path=str(grant))

    grant.unlink()
    grant.mkdir()
    (grant / "private.txt").write_text("needle private", encoding="utf-8")
    result = await grep.execute(pattern="needle", path=str(grant))
    assert "outside allowed directory" in result
    assert "needle private" not in result

    # TOCTOU replacement after grant check
    race_root = _case_dir(tmp_path, "race")
    race_ws = _case_dir(race_root, "workspace")
    race_grant = race_root / "history.jsonl"
    race_grant.write_text("needle history", encoding="utf-8")
    resolve_read = WorkspaceFiles._read_path

    def replace_after_grant(files, path, **kwargs):
        target = resolve_read(files, path, **kwargs)
        if target == race_grant.resolve() and target.is_file():
            target.unlink()
            target.mkdir()
            (target / "private.txt").write_text("needle private", encoding="utf-8")
        return target

    with monkeypatch.context() as mp:
        mp.setattr(WorkspaceFiles, "_read_path", replace_after_grant)
        tool = GrepTool(
            workspace=race_ws, allowed_dir=race_ws, extra_read_allowed_files=[race_grant],
        )
        race_result = await tool.execute(pattern="needle", path=str(race_grant))
    assert is_tool_error_result(race_result)
    assert "outside allowed directory" in race_result
    assert "needle private" not in race_result


@pytest.mark.asyncio
async def test_search_workers_keep_event_loop_responsive_and_stop_on_cancellation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. find_files scan keeps event loop responsive
    resp_dir = _case_dir(tmp_path, "responsive")
    (resp_dir / "match.txt").write_text("ok\n", encoding="utf-8")
    find_tool = FindFilesTool(workspace=resp_dir, allowed_dir=resp_dir)
    original_iter_paths = find_tool._iter_paths
    started = threading.Event()
    release = threading.Event()

    def blocking_iter_paths(tree, **kwargs):
        started.set()
        if not release.wait(timeout=1):
            raise TimeoutError("test did not release find_files traversal")
        yield from original_iter_paths(tree, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(find_tool, "_iter_paths", blocking_iter_paths)
        task = asyncio.create_task(find_tool.execute(path="."))
        try:
            assert await asyncio.to_thread(started.wait, 0.5)
            for _ in range(3):
                await asyncio.sleep(0.01)
            assert not task.done()
        finally:
            release.set()
        assert await asyncio.wait_for(task, timeout=0.5) == "match.txt"

    # 2. find_files cancellation stops worker scan
    cancel_find_dir = _case_dir(tmp_path, "cancel_find")
    cancel_find_tool = FindFilesTool(workspace=cancel_find_dir, allowed_dir=cancel_find_dir)
    find_started, find_stopped = threading.Event(), threading.Event()

    def cancellable_iter_paths(_tree, *, budget, **_kwargs):
        find_started.set()
        if not budget.cancelled.wait(timeout=1):
            raise TimeoutError("find_files worker did not receive cancellation")
        find_stopped.set()
        if False:
            yield

    with monkeypatch.context() as mp:
        mp.setattr(cancel_find_tool, "_iter_paths", cancellable_iter_paths)
        task = asyncio.create_task(cancel_find_tool.execute(path="."))
        assert await asyncio.to_thread(find_started.wait, 0.5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=0.2)
    assert await asyncio.to_thread(find_stopped.wait, 0.5)

    # 3. grep scan yields and cancellation stops worker
    cancel_grep_dir = _case_dir(tmp_path, "cancel_grep")
    grep_tool = GrepTool(workspace=cancel_grep_dir)
    grep_started, grep_stopped = threading.Event(), threading.Event()

    def blocking_iter_files(tree, budget):
        grep_started.set()
        try:
            if not budget.cancelled.wait(timeout=2):
                raise TimeoutError("worker did not receive cancellation")
            budget.checkpoint()
            yield tree.root / "unreachable.txt"
        finally:
            grep_stopped.set()

    with monkeypatch.context() as mp:
        mp.setattr(grep_tool, "_iter_files", blocking_iter_files)
        task = asyncio.create_task(grep_tool.execute(pattern="needle"))
        try:
            assert await asyncio.to_thread(grep_started.wait, 1)
            await asyncio.sleep(0)
            assert not task.done()
        finally:
            task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=0.5)
    assert await asyncio.to_thread(grep_stopped.wait, 1)


@pytest.mark.asyncio
async def test_search_enforces_path_and_time_scan_budgets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # find_files path budget counts directories for both path and modified sorts
    dirs_root = _case_dir(tmp_path, "find_path_budget")
    (dirs_root / "one").mkdir()
    (dirs_root / "two").mkdir()
    for sort in ("path", "modified"):
        with monkeypatch.context() as mp:
            mp.setattr(FindFilesTool, "_MAX_SCAN_PATHS", 1)
            result = await FindFilesTool(workspace=dirs_root, allowed_dir=dirs_root).execute(
                path=".", sort=sort,
            )
        assert result.startswith("Error: find_files scan exceeded 1 paths"), f"sort={sort}"

    # find_files enforces time budget
    time_root = _case_dir(tmp_path, "find_time_budget")
    (time_root / "match.txt").write_text("ok\n", encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(FindFilesTool, "_MAX_SCAN_SECONDS", 0.0)
        result = await FindFilesTool(workspace=time_root, allowed_dir=time_root).execute(path=".")
    assert result.startswith("Error: find_files scan exceeded 0 seconds")

    # grep enforces path and time budgets
    grep_root = _case_dir(tmp_path, "grep_budget")
    (grep_root / "source.txt").write_text("ordinary", encoding="utf-8")
    for budget, value in (("_MAX_SCAN_PATHS", 0), ("_MAX_SCAN_SECONDS", 0)):
        with monkeypatch.context() as mp:
            mp.setattr(GrepTool, budget, value)
            result = await GrepTool(workspace=grep_root).execute(pattern="absent")
        assert result.startswith("Error: grep scan exceeded 0"), f"budget={budget}"


@pytest.mark.asyncio
async def test_grep_content_filtering_and_schema(tmp_path: Path) -> None:
    # Glob filter and explicit context
    glob_dir = _case_dir(tmp_path, "glob_ctx")
    (glob_dir / "src").mkdir()
    (glob_dir / "src" / "main.py").write_text("alpha\nbeta\nmatch_here\ngamma\n", encoding="utf-8")
    (glob_dir / "README.md").write_text("match_here\n", encoding="utf-8")
    result = await GrepTool(workspace=glob_dir, allowed_dir=glob_dir).execute(
        pattern="match_here", path=".", glob="*.py", output_mode="content",
        context_before=1, context_after=1,
    )
    assert "src/main.py:3" in result
    assert "  2| beta" in result
    assert "> 3| match_here" in result
    assert "  4| gamma" in result
    assert "README.md" not in result

    # Default match context (5 lines before/after)
    default_ctx_dir = _case_dir(tmp_path, "default_ctx")
    (default_ctx_dir / "src").mkdir()
    (default_ctx_dir / "src" / "main.py").write_text(
        "\n".join(f"line {line}" for line in range(1, 6))
        + "\nmatch_here\n"
        + "\n".join(f"line {line}" for line in range(7, 13)),
        encoding="utf-8",
    )
    result = await GrepTool(workspace=default_ctx_dir, allowed_dir=default_ctx_dir).execute(
        pattern="match_here", path="src",
    )
    assert "src/main.py:6" in result
    assert "  1| line 1" in result
    assert "> 6| match_here" in result
    assert "  11| line 11" in result
    assert "line 12" not in result

    # Case-insensitive and fixed-strings literal matching
    flags_dir = _case_dir(tmp_path, "flags")
    (flags_dir / "memory").mkdir()
    (flags_dir / "memory" / "HISTORY.md").write_text(
        "[2026-04-02 10:00] OAuth token rotated\n", encoding="utf-8",
    )
    flags_tool = GrepTool(workspace=flags_dir, allowed_dir=flags_dir)
    ci_res = await flags_tool.execute(
        pattern="oauth", path="memory/HISTORY.md", case_insensitive=True, output_mode="content",
    )
    assert "memory/HISTORY.md:1" in ci_res
    assert "OAuth token rotated" in ci_res
    fixed_res = await flags_tool.execute(
        pattern="[2026-04-02 10:00]", path="memory/HISTORY.md", fixed_strings=True, output_mode="content",
    )
    assert "memory/HISTORY.md:1" in fixed_res
    assert "[2026-04-02 10:00] OAuth token rotated" in fixed_res

    # Type filter limits files
    type_dir = _case_dir(tmp_path, "type_filter")
    (type_dir / "src").mkdir()
    (type_dir / "src" / "a.py").write_text("needle\n", encoding="utf-8")
    (type_dir / "src" / "b.md").write_text("needle\n", encoding="utf-8")
    type_res = await GrepTool(workspace=type_dir, allowed_dir=type_dir).execute(
        pattern="needle", path="src", type="py", output_mode="files_with_matches",
    )
    assert type_res.splitlines() == ["src/a.py"]

    # Schema is concise and hides internal limits
    schema_tool = GrepTool(workspace=tmp_path, allowed_dir=tmp_path)
    properties = schema_tool.parameters["properties"]
    assert len(schema_tool.description) < 150
    assert "head_limit" in properties
    assert "max_matches" not in properties
    assert "max_results" not in properties


@pytest.mark.asyncio
async def test_grep_ranked_output_modes_and_counts(tmp_path: Path) -> None:
    # files_with_matches returns unique paths ordered by mtime
    unique_dir = _case_dir(tmp_path, "unique")
    (unique_dir / "src").mkdir()
    a = unique_dir / "src" / "a.py"
    b = unique_dir / "src" / "b.py"
    a.write_text("needle\nneedle\n", encoding="utf-8")
    b.write_text("needle\n", encoding="utf-8")
    os.utime(a, (1, 1))
    os.utime(b, (2, 2))
    result = await GrepTool(workspace=unique_dir, allowed_dir=unique_dir).execute(
        pattern="needle", path="src", output_mode="files_with_matches",
    )
    assert result.splitlines() == ["src/b.py", "src/a.py"]

    # Ranked modes preserve order and totals when paging
    ranked_dir = _case_dir(tmp_path, "ranked")
    (ranked_dir / "src").mkdir()
    for name, mtime, matches in (("c.py", 2, 3), ("b.py", 2, 2), ("a.py", 1, 1)):
        path = ranked_dir / "src" / name
        path.write_text("needle\n" * matches, encoding="utf-8")
        os.utime(path, (mtime, mtime))
    ranked_tool = GrepTool(workspace=ranked_dir, allowed_dir=ranked_dir)
    for mode in ("files_with_matches", "count"):
        res = await ranked_tool.execute(
            pattern="needle", path="src", output_mode=mode, head_limit=1, offset=1,
        )
        assert res.splitlines() == [
            "src/c.py: 3" if mode == "count" else "src/c.py",
            "",
            "(pagination: limit=1, offset=1; use offset=2 to continue)",
            *(["(total matches: 6 in 3 files)"] if mode == "count" else []),
        ], f"mode={mode}"

    # Count mode reports per-file counts and totals
    count_dir = _case_dir(tmp_path, "counts")
    (count_dir / "logs").mkdir()
    (count_dir / "logs" / "one.log").write_text("warn\nok\nwarn\n", encoding="utf-8")
    (count_dir / "logs" / "two.log").write_text("warn\n", encoding="utf-8")
    count_res = await GrepTool(workspace=count_dir, allowed_dir=count_dir).execute(
        pattern="warn", path="logs", output_mode="count",
    )
    assert "logs/one.log: 2" in count_res
    assert "logs/two.log: 1" in count_res
    assert "total matches: 3 in 2 files" in count_res

    # files_with_matches respects max_results alias
    max_dir = _case_dir(tmp_path, "max_results")
    (max_dir / "src").mkdir()
    for idx, name in enumerate(("a.py", "b.py", "c.py"), start=1):
        file_path = max_dir / "src" / name
        file_path.write_text("needle\n", encoding="utf-8")
        os.utime(file_path, (idx, idx))
    max_res = await GrepTool(workspace=max_dir, allowed_dir=max_dir).execute(
        pattern="needle", path="src", output_mode="files_with_matches", max_results=2,
    )
    assert max_res.splitlines()[:2] == ["src/c.py", "src/b.py"]
    assert "pagination: limit=2, offset=0" in max_res


@pytest.mark.asyncio
async def test_grep_context_merging_long_lines_and_size_pagination(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Oversized matching line remains visible and within result char budget
    huge_dir = _case_dir(tmp_path, "huge_line")
    (huge_dir / "huge-line.txt").write_text("x" * 130_000 + "needle" + "y" * 10_000, encoding="utf-8")
    res = await GrepTool(workspace=huge_dir, allowed_dir=huge_dir).execute(
        pattern="needle", path="huge-line.txt", fixed_strings=True, context_before=0, context_after=0,
    )
    assert "huge-line.txt:1" in res
    assert "needle" in res
    assert "No matches found" not in res
    assert len(res) < GrepTool._MAX_RESULT_CHARS

    # 2. Marks a long line already present as context
    long_ctx_dir = _case_dir(tmp_path, "long_ctx")
    (long_ctx_dir / "source.txt").write_text(
        "needle first\n" + "x" * 3000 + "needle late" + "y" * 1000, encoding="utf-8",
    )
    res = await GrepTool(workspace=long_ctx_dir).execute(pattern="needle")
    assert re.findall(r"^> (\d+)\|", res, re.M) == ["1", "2"]
    assert "needle first" in res and "needle late" in res
    assert res.count("source.txt:") == 1
    assert len(res) < 2100

    # 3. Size limit returns a resumable offset
    resume_dir = _case_dir(tmp_path, "resumable")
    content = "\n".join(f"needle-{line}-" + "x" * 80 for line in range(1, 11))
    (resume_dir / "many.txt").write_text(content, encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(GrepTool, "_MAX_RESULT_CHARS", 350)
        tool = GrepTool(workspace=resume_dir, allowed_dir=resume_dir)
        first = await tool.execute(
            pattern="needle", path="many.txt", fixed_strings=True,
            context_before=0, context_after=0, head_limit=10,
        )
        continuation = re.search(r"use offset=(\d+) to continue", first)
        assert continuation is not None
        next_offset = int(continuation.group(1))
        assert next_offset > 0
        second = await tool.execute(
            pattern="needle", path="many.txt", fixed_strings=True,
            context_before=0, context_after=0, head_limit=10, offset=next_offset,
        )
    first_headers = {line for line in first.splitlines() if line.startswith("many.txt:")}
    second_headers = {line for line in second.splitlines() if line.startswith("many.txt:")}
    assert second_headers
    assert first_headers.isdisjoint(second_headers)

    # 4. Merges context and pages by matches
    merge_dir = _case_dir(tmp_path, "merge")
    (merge_dir / "source.txt").write_text(
        "before\nneedle one\nneedle two\nneedle three\nafter\n", encoding="utf-8",
    )
    merge_tool = GrepTool(workspace=merge_dir)
    first_merge = await merge_tool.execute(pattern="needle", head_limit=2)
    assert first_merge.count("source.txt:") == 1
    assert first_merge.count("| before") == 1
    assert first_merge.count("| needle one") == 1
    assert first_merge.count("| needle two") == 1
    assert "> 2| needle one" in first_merge and "> 3| needle two" in first_merge
    assert "use offset=2 to continue" in first_merge
    second_merge = await merge_tool.execute(pattern="needle", head_limit=2, offset=2)
    assert re.findall(r"^> (\d+)\|", second_merge, re.M) == ["4"]
    assert "to continue" not in second_merge

    # 5. Size pages do not lose merged matches
    size_merge_dir = _case_dir(tmp_path, "size_merge")
    (size_merge_dir / "source.txt").write_text(
        "\n".join(f"needle {n} " + "x" * 50 for n in range(30)), encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setattr(GrepTool, "_MAX_RESULT_CHARS", 800)
        size_tool = GrepTool(workspace=size_merge_dir)
        seen: list[str] = []
        offset = 0
        for _ in range(30):
            page = await size_tool.execute(pattern="needle", offset=offset, head_limit=0)
            seen.extend(re.findall(r"^> (\d+)\|", page, re.M))
            continuation = re.search(r"use offset=(\d+) to continue", page)
            if continuation is None:
                break
            next_offset = int(continuation[1])
            assert next_offset > offset
            offset = next_offset
    assert seen == [str(n) for n in range(1, 31)]

    # 6. Large first context still advances
    large_first_dir = _case_dir(tmp_path, "large_first")
    (large_first_dir / "source.txt").write_text("x" * 1000 + "\nneedle\n" + "x" * 1000, encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(GrepTool, "_MAX_RESULT_CHARS", 350)
        large_res = await GrepTool(workspace=large_first_dir).execute(pattern="needle")
    assert "> 2| needle" in large_res
    assert "use offset=1 to continue" in large_res
    assert "No matches" not in large_res

    # 7. Context page counts matches across files
    multi_dir = _case_dir(tmp_path, "multi_file")
    (multi_dir / "a.txt").write_text("needle a1\nneedle a2\n", encoding="utf-8")
    (multi_dir / "b.txt").write_text("needle b1\nneedle b2\n", encoding="utf-8")
    multi_tool = GrepTool(workspace=multi_dir)
    mid_page = await multi_tool.execute(pattern="needle", offset=1, head_limit=2)
    assert mid_page == (
        "a.txt:2\n  1| needle a1\n> 2| needle a2\n\n"
        "b.txt:1\n> 1| needle b1\n  2| needle b2\n\n"
        "(pagination: limit=2, offset=1; use offset=3 to continue)"
    )
    last_page = await multi_tool.execute(pattern="needle", offset=3, head_limit=2)
    assert last_page == "b.txt:2\n  1| needle b1\n> 2| needle b2\n\n(pagination: offset=3)"


@pytest.mark.asyncio
async def test_search_path_pagination_and_json_integer_arguments(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Path pages respect size limit and continue across find_files, files_with_matches, count
    pages_dir = _case_dir(tmp_path, "path_pages")
    for n in range(20):
        target = pages_dir / (f"file-{n:02}-" + "x" * 50 + ".txt")
        target.write_text("needle", encoding="utf-8")
        os.utime(target, (1, 1))
    expected_names = sorted(path.name for path in pages_dir.iterdir())
    for mode in ("find_files", "files_with_matches", "count"):
        tool_class = FindFilesTool if mode == "find_files" else GrepTool
        args = {} if mode == "find_files" else {"pattern": "needle", "output_mode": mode}
        with monkeypatch.context() as mp:
            mp.setattr(tool_class, "_MAX_RESULT_CHARS", 200)
            tool = tool_class(workspace=pages_dir)
            seen: list[str] = []
            offset = 0
            for _ in range(20):
                result = await tool.execute(offset=offset, head_limit=0, **args)
                seen.extend(re.findall(r"^(file-.*?\.txt)", result, re.M))
                continuation = re.search(r"use offset=(\d+) to continue", result)
                if continuation is None:
                    break
                assert int(continuation[1]) > offset, f"mode={mode}"
                offset = int(continuation[1])
        assert seen == expected_names, f"mode={mode}"

    # JSON integer floats accepted for pagination and context arguments
    json_dir = _case_dir(tmp_path, "json_ints")
    for name in ("a.txt", "b.txt", "c.txt"):
        (json_dir / name).write_text("before\nneedle\nafter\n", encoding="utf-8")
    for operation in ("find_files", "grep_content", "grep_files"):
        if operation == "find_files":
            tool = FindFilesTool(workspace=json_dir)
            arguments: dict[str, object] = {"head_limit": 1.0, "offset": 1.0}
        else:
            tool = GrepTool(workspace=json_dir)
            arguments = {
                "pattern": "needle",
                "head_limit": 1.0,
                "offset": 1.0,
                "context_before": 1.0,
                "context_after": 1.0,
            }
            if operation == "grep_files":
                arguments["output_mode"] = "files_with_matches"
        registry = ToolRegistry()
        registry.register(tool)
        integers = {
            key: int(value) if isinstance(value, float) else value
            for key, value in arguments.items()
        }
        expected = await registry.execute(tool.name, integers)
        result = await registry.execute(tool.name, arguments)
        assert not is_tool_error_result(expected), f"operation={operation}"
        assert result == expected, f"operation={operation}"
        assert type(arguments["head_limit"]) is float
        assert type(arguments["offset"]) is float


@pytest.mark.asyncio
async def test_grep_binary_and_file_size_limits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Skipped binary and large files reporting
    skip_dir = _case_dir(tmp_path, "skip_report")
    (skip_dir / "binary.bin").write_bytes(b"\x00\x01\x02")
    (skip_dir / "large.txt").write_text("x" * 20, encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(GrepTool, "_MAX_FILE_BYTES", 10)
        result = await GrepTool(workspace=skip_dir, allowed_dir=skip_dir).execute(
            pattern="needle", path=".",
        )
    assert "No matches found" in result
    assert "skipped 1 binary/unreadable files" in result
    assert "skipped 1 large files" in result

    # Keeps read limit when an open file grows during read
    open_regular_file = file_execution._open_regular_file
    for exceeds_limit in (False, True):
        grow_dir = _case_dir(tmp_path, f"grow_{exceeds_limit}")
        target = grow_dir / "growing.log"
        target.write_bytes(b"start\n")

        @contextmanager
        def grow_after_stat(path, *, dir_fd=None, _target=target, _exceeds=exceeds_limit):
            with open_regular_file(path, dir_fd=dir_fd) as (stream, size):
                with _target.open("ab") as writer:
                    writer.write(b"needle\n" + (b"x" * 64 if _exceeds else b""))
                yield stream, size

        with monkeypatch.context() as mp:
            mp.setattr(file_execution, "_open_regular_file", grow_after_stat)
            mp.setattr(GrepTool, "_MAX_EXPLICIT_FILE_BYTES", 64)
            grow_res = await GrepTool(workspace=grow_dir).execute(
                pattern="needle", path="growing.log", output_mode="files_with_matches",
            )
        if exceeds_limit:
            assert grow_res.startswith("No matches found")
            assert "skipped 1 large files" in grow_res
        else:
            assert grow_res == "growing.log"

    # Explicit file gets a larger bounded limit than directory traversal
    explicit_dir = _case_dir(tmp_path, "explicit_limit")
    large_file = explicit_dir / "history.jsonl"
    large_file.write_text("needle\n" + "x" * 20, encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(GrepTool, "_MAX_FILE_BYTES", 10)
        mp.setattr(GrepTool, "_MAX_EXPLICIT_FILE_BYTES", 100)
        tool = GrepTool(workspace=explicit_dir, allowed_dir=explicit_dir)
        explicit_result = await tool.execute(pattern="needle", path=str(large_file), output_mode="content")
        directory_result = await tool.execute(pattern="needle", path=".")
        mp.setattr(GrepTool, "_MAX_EXPLICIT_FILE_BYTES", 10)
        capped_result = await tool.execute(pattern="needle", path=str(large_file))
    assert "needle" in explicit_result
    assert "skipped 1 large files" in directory_result
    assert "skipped 1 large files" in capped_result


@pytest.mark.asyncio
async def test_grep_document_formats_and_locators(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import fitz
    from docx import Document
    from openpyxl import Workbook
    from pptx import Presentation
    from pptx.util import Inches
    from pypdf import PdfWriter

    from nanobot.utils import document as document_utils
    from nanobot.utils.document import DocumentLineSource, LocatedDocumentLine

    # XLSX with various declared dimensions (including understated ranges)
    for declared_dimension in ("A1:B2", "A1:A1", "A1:A2", "A1:B1"):
        xlsx_dir = _case_dir(tmp_path, f"xlsx_{declared_dimension.replace(':', '_')}")
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", xlsx_dir / "config.json")
            workbook_path = xlsx_dir / "people.xlsx"
            workbook = Workbook()
            sheet = workbook.active
            sheet.title = "People"
            sheet.append(["Name", "Role"])
            sheet.append(["Ada", "Engineer"])
            workbook.save(workbook_path)
            workbook.close()
            with ZipFile(workbook_path) as archive:
                entries = {item.filename: archive.read(item) for item in archive.infolist()}
            entries["xl/worksheets/sheet1.xml"] = entries["xl/worksheets/sheet1.xml"].replace(
                b'<dimension ref="A1:B2"', f'<dimension ref="{declared_dimension}"'.encode(),
            )
            with ZipFile(workbook_path, "w") as archive:
                for name, data in entries.items():
                    archive.writestr(name, data)

            assert extract_text(workbook_path) == "--- Sheet: People ---\nName\tRole\nAda\tEngineer"
            result = await GrepTool(workspace=xlsx_dir, allowed_dir=xlsx_dir).execute(
                pattern="Engineer", path="people.xlsx", fixed_strings=True,
            )
        assert "people.xlsx:3" in result, f"declared_dimension={declared_dimension}"
        assert "sheet='People',row=2,cell=B2" in result
        assert "Ada\tEngineer" in result

    # XLSX beyond attachment preview limit
    long_xlsx_dir = _case_dir(tmp_path, "xlsx_long")
    long_wb_path = long_xlsx_dir / "long.xlsx"
    long_wb = Workbook()
    long_sheet = long_wb.active
    long_sheet.title = "Data"
    for row in range(1, 20):
        long_sheet.append([f"ordinary-row-{row}"])
    long_sheet.append(["late-needle"])
    long_wb.save(long_wb_path)
    long_wb.close()
    with monkeypatch.context() as mp:
        mp.setattr(document_utils, "_MAX_TEXT_LENGTH", 50)
        preview = document_utils.extract_text(long_wb_path)
        assert preview is not None and "late-needle" not in preview
        long_res = await GrepTool(workspace=long_xlsx_dir, allowed_dir=long_xlsx_dir).execute(
            pattern="late-needle", path="long.xlsx", fixed_strings=True,
        )
    assert "late-needle" in long_res
    assert "sheet='Data',row=20,cell=A20" in long_res
    assert "No matches found" not in long_res

    # DOCX paragraph locator
    docx_dir = _case_dir(tmp_path, "docx")
    document_path = docx_dir / "notes.docx"
    document = Document()
    document.add_paragraph("Introduction")
    document.add_paragraph("late needle")
    document.save(document_path)
    docx_res = await GrepTool(workspace=docx_dir, allowed_dir=docx_dir).execute(
        pattern="late needle", path="notes.docx", fixed_strings=True,
    )
    assert "notes.docx:3 [paragraph=2]" in docx_res
    assert "late needle" in docx_res

    # PPTX slide locator
    pptx_dir = _case_dir(tmp_path, "pptx")
    presentation_path = pptx_dir / "deck.pptx"
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    textbox = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    textbox.text_frame.text = "slide needle"
    presentation.save(presentation_path)
    pptx_res = await GrepTool(workspace=pptx_dir, allowed_dir=pptx_dir).execute(
        pattern="slide needle", path="deck.pptx", fixed_strings=True,
    )
    assert "deck.pptx:2 [slide=1,line=1]" in pptx_res
    assert "slide needle" in pptx_res

    # PDF page locator and invalid page ranges
    pdf_dir = _case_dir(tmp_path, "pdf")
    pdf_path = pdf_dir / "notes.pdf"
    pdf_doc = fitz.open()
    pdf_doc.new_page().insert_text((72, 72), "pdf needle")
    pdf_doc.save(pdf_path)
    pdf_doc.close()
    pdf_tool = GrepTool(workspace=pdf_dir, allowed_dir=pdf_dir)
    pdf_res = await pdf_tool.execute(pattern="pdf needle", path="notes.pdf", fixed_strings=True)
    assert "notes.pdf:2 [page=1,line=1]" in pdf_res
    assert "pdf needle" in pdf_res

    blank_pdf = pdf_dir / "one-page.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    with blank_pdf.open("wb") as output:
        writer.write(output)
    bad_pages = await pdf_tool.execute(pattern="needle", path="one-page.pdf", pages="bad")
    assert bad_pages.startswith("Error: Invalid PDF page range 'bad'")
    assert "binary/unreadable" not in bad_pages
    out_of_bounds = await pdf_tool.execute(pattern="needle", path="one-page.pdf", pages="99")
    assert out_of_bounds == (
        "Error: Invalid PDF page range '99': document has 1 page; "
        "use a page number or range within 1-1."
    )

    # Document stream closes cleanly and preserves locators across output modes
    stream_dir = _case_dir(tmp_path, "doc_stream")
    (stream_dir / "source.pdf").write_bytes(b"placeholder")
    for mode in ("content", "count", "files_with_matches"):
        visited: list[int] = []
        closed: list[bool] = []

        def document_lines(_visited=visited, _closed=closed):
            try:
                yield LocatedDocumentLine("Page 1", 1, "", searchable=False)
                for n in range(2, 102):
                    _visited.append(n)
                    yield LocatedDocumentLine("needle", n, f"page=1,line={n - 1}")
            finally:
                _closed.append(True)

        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.utils.document.open_document_line_source",
                lambda *_args, _gen=document_lines, **_kwargs: DocumentLineSource(_gen(), "pages=2-3"),
            )
            stream_res = await GrepTool(workspace=stream_dir).execute(
                pattern="needle", path="source.pdf", output_mode=mode,
                head_limit=1, context_before=0, context_after=1,
            )
        assert closed == [True], f"mode={mode}"
        assert "(source.pdf: continue PDF search with pages=2-3)" in stream_res
        if mode == "content":
            assert stream_res.startswith("source.pdf:2 [page=1,line=1]\n> 2 [page=1,line=1]| needle")
            assert "use offset=1 to continue" in stream_res
            assert visited == [2, 3, 4]
        elif mode == "count":
            assert stream_res.startswith("source.pdf: 100")
            assert len(visited) == 100
        else:
            assert stream_res.startswith("source.pdf\n")
            assert visited == [2]


@pytest.mark.asyncio
async def test_grep_uses_document_link_name_for_format(tmp_path: Path) -> None:
    import fitz
    from openpyxl import Workbook

    for suffix, locator in ((".pdf", "[page=1,line=1]"), (".xlsx", "[sheet='Sheet',row=1,cell=A1]")):
        case_root = _case_dir(tmp_path, f"doc_link_{suffix.lstrip('.')}")
        target = case_root / "stored-content"
        link = case_root / f"manual{suffix}"
        if suffix == ".pdf":
            with fitz.open() as document:
                document.new_page().insert_text((72, 72), "document needle")
                document.save(target)
        else:
            workbook = Workbook()
            workbook["Sheet"]["A1"] = "document needle"
            workbook.save(target)
            workbook.close()
        try:
            link.symlink_to(target)
        except (NotImplementedError, OSError):
            pytest.skip("symlinks unavailable")

        result = await GrepTool(workspace=case_root, allowed_dir=case_root).execute(
            pattern="document needle", path=".", glob=f"*{suffix}", fixed_strings=True,
        )
        assert f"{link.name}:2 {locator}" in result, f"suffix={suffix}"
        assert "document needle" in result


@pytest.mark.asyncio
async def test_agent_loop_and_subagent_search_registration_and_skills(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for use_rg in (True, False):
        # AgentLoop registers rg or find_files + grep
        loop_dir = _case_dir(tmp_path, f"loop_rg_{use_rg}")
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.rg.RgTool.enabled", lambda ctx, _flag=use_rg: _flag)
            provider = MagicMock()
            provider.get_default_model.return_value = "test-model"
            loop = make_agent_loop(
                bus=MessageBus(), provider=provider, workspace=loop_dir, model="test-model",
            )
            assert ("rg" in loop.tools.tool_names) == use_rg
            assert ("find_files" in loop.tools.tool_names) == (not use_rg)
            assert ("grep" in loop.tools.tool_names) == (not use_rg)

        # SubagentManager registers matching search backend
        sub_dir = _case_dir(tmp_path, f"subagent_rg_{use_rg}")
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.rg.RgTool.enabled", lambda ctx, _flag=use_rg: _flag)
            provider = MagicMock()
            provider.get_default_model.return_value = "test-model"
            provider.generation = GenerationSettings()
            mgr = SubagentManager(
                consolidator=MagicMock(spec=Consolidator),
                workspace=sub_dir,
                bus=MessageBus(),
                max_tool_result_chars=4096,
            )
            captured: dict[str, list[str]] = {}

            async def fake_run(spec, _captured=captured):
                _captured["tool_names"] = spec.tools.tool_names
                return SimpleNamespace(
                    stop_reason="ok", final_content="done", tool_events=[], error=None,
                )

            mgr.runner.run = fake_run
            mgr._announce_result = AsyncMock()
            await mgr.spawn(
                task="search task",
                label="label",
                origin_channel="cli",
                origin_chat_id="direct",
                runtime=LLMRuntime.capture(provider, "test-model", context_window_tokens=128_000),
            )
            await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)

        assert ("rg" in captured["tool_names"]) == use_rg
        assert ("find_files" in captured["tool_names"]) == (not use_rg)
        assert ("grep" in captured["tool_names"]) == (not use_rg)

    # Subagent prompt respects disabled skills
    skills_root = _case_dir(tmp_path, "disabled_skills")
    skills_dir = skills_root / "skills"
    (skills_dir / "alpha").mkdir(parents=True)
    (skills_dir / "alpha" / "SKILL.md").write_text("# Alpha\n\nhidden\n", encoding="utf-8")
    (skills_dir / "beta").mkdir(parents=True)
    (skills_dir / "beta" / "SKILL.md").write_text("# Beta\n\nshown\n", encoding="utf-8")
    mgr = SubagentManager(
        consolidator=MagicMock(spec=Consolidator),
        workspace=skills_root,
        bus=MessageBus(),
        max_tool_result_chars=4096,
        disabled_skills=["alpha"],
    )
    prompt = mgr._build_subagent_prompt()
    assert "alpha" not in prompt
    assert "beta" in prompt


# ── MST search tests ────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_web_search_mst_success(monkeypatch) -> None:
    async def fake_mst_search(self, query: str, n: int) -> str:
        captured["query"] = query
        captured["n"] = n
        return "Result 1\nhttps://example.com/1\nsnippet one"

    captured: dict = {}
    monkeypatch.setattr(WebSearchTool, "_search_mst", fake_mst_search)
    tool = WebSearchTool(config=WebSearchConfig(provider="mst"))
    result = await tool.execute("test query", count=3)

    assert captured["query"] == "test query"
    assert captured["n"] == 3
    assert "Result 1" in result
    assert "https://example.com/1" in result


@pytest.mark.asyncio
async def test_web_search_mst_no_package(monkeypatch) -> None:
    with patch.dict(sys.modules, {"mst": None}):
        tool = WebSearchTool(config=WebSearchConfig(provider="mst"))
        result = await tool.execute("test query")

    assert (
        "mst support is not installed" in result
        and "nanobot plugins enable mst" in result
    )


class _FakeMSTError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(f"mst error ({code})")
        self.code = code


def _mst_module(**kwargs: object) -> SimpleNamespace:
    return SimpleNamespace(MSTError=_FakeMSTError, **kwargs)


@pytest.mark.asyncio
async def test_web_search_mst_env_engines(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_search_async(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": []}

    monkeypatch.setitem(sys.modules, "mst", _mst_module(search_async=fake_search_async))
    tool = WebSearchTool(config=WebSearchConfig(provider="mst", mst_engines=[]))

    with patch.dict(os.environ, {"MST_ENGINES": "ddg,google"}):
        assert await tool.execute("test query") == "No results for: test query"

    assert captured["engines"] == ["ddg", "google"]


@pytest.mark.asyncio
async def test_web_search_mst_env_weights(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_search_async(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": []}

    monkeypatch.setitem(sys.modules, "mst", _mst_module(search_async=fake_search_async))
    tool = WebSearchTool(config=WebSearchConfig(provider="mst", mst_weights={}))

    with patch.dict(os.environ, {"MST_WEIGHTS": json.dumps({"brave": 2.0})}):
        assert await tool.execute("test query") == "No results for: test query"

    assert captured["weights"] == {"brave": 2.0}


@pytest.mark.asyncio
async def test_web_search_mst_config_engines_override_env(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_search_async(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": []}

    monkeypatch.setitem(sys.modules, "mst", _mst_module(search_async=fake_search_async))
    tool = WebSearchTool(
        config=WebSearchConfig(provider="mst", mst_engines=["bing"]),
    )

    with patch.dict(os.environ, {"MST_ENGINES": "ddg,google"}):
        await tool.execute("test query")

    # Config takes priority over env var
    assert captured["engines"] == ["bing"]


@pytest.mark.asyncio
async def test_web_search_mst_custom_timeout(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_search_async(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": []}

    monkeypatch.setitem(sys.modules, "mst", _mst_module(search_async=fake_search_async))
    tool = WebSearchTool(config=WebSearchConfig(provider="mst", timeout=15))

    await tool.execute("test query")

    assert captured["timeout"] == "15s"
    assert "proxy" not in captured


@pytest.mark.asyncio
async def test_web_search_mst_forwards_shared_proxy(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_search_async(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": []}

    monkeypatch.setitem(sys.modules, "mst", _mst_module(search_async=fake_search_async))
    proxy = "socks5h://user:pass@127.0.0.1:1080"
    tool = WebSearchTool(config=WebSearchConfig(provider="mst"), proxy=proxy)

    assert await tool.execute("test query") == "No results for: test query"
    assert captured["proxy"] == proxy


@pytest.mark.asyncio
async def test_web_search_mst_proxy_requires_supported_binding(monkeypatch) -> None:
    def legacy_search(
        query: str,
        engines: object = None,
        limit: int = 10,
        offset: int = 0,
        rrf_k: int = 60,
        timeout: str = "8s",
        weights: object = None,
    ) -> dict[str, object]:
        raise AssertionError("mst without proxy support must not run when a proxy is configured")

    monkeypatch.setitem(sys.modules, "mst", _mst_module(search=legacy_search))
    tool = WebSearchTool(
        config=WebSearchConfig(provider="mst"),
        proxy="http://127.0.0.1:8080",
    )

    result = await tool.execute("test query")

    assert "0.6.0" in result


@pytest.mark.asyncio
async def test_web_search_mst_no_results_is_not_an_error(monkeypatch) -> None:
    def fake_search(**_kwargs: object) -> dict[str, object]:
        raise _FakeMSTError("no_results")

    monkeypatch.setitem(
        sys.modules,
        "mst",
        _mst_module(
            search=fake_search,
            list_engines=lambda: [{"name": "ddg", "status": "ready"}],
        ),
    )
    tool = WebSearchTool(config=WebSearchConfig(provider="mst"))

    assert await tool.execute("nothing here") == "No results for: nothing here"


@pytest.mark.parametrize(
    ("status", "label"),
    [("missing-key", "missing API key"), ("disabled", "disabled")],
)
@pytest.mark.asyncio
async def test_web_search_mst_no_results_reports_unready_engine(
    monkeypatch,
    status: str,
    label: str,
) -> None:
    def fake_search(**_kwargs: object) -> dict[str, object]:
        raise _FakeMSTError("no_results")

    def fake_list_engines() -> list[dict[str, object]]:
        return [
            {"name": "brave", "status": status},
            {"name": "ddg", "status": "ready"},
        ]

    monkeypatch.setitem(
        sys.modules,
        "mst",
        _mst_module(search=fake_search, list_engines=fake_list_engines),
    )
    tool = WebSearchTool(config=WebSearchConfig(provider="mst", mst_engines=["brave"]))

    result = await tool.execute("nothing here")

    assert "mst engines are not ready" in result
    assert f"brave ({label})" in result


@pytest.mark.asyncio
async def test_web_search_mst_no_results_reports_no_ready_engines(monkeypatch) -> None:
    def fake_search(**_kwargs: object) -> dict[str, object]:
        raise _FakeMSTError("no_results")

    def fake_list_engines() -> list[dict[str, object]]:
        return [
            {"name": "ddg", "status": "missing-key"},
            {"name": "google", "status": "disabled"},
        ]

    monkeypatch.setitem(
        sys.modules,
        "mst",
        _mst_module(search=fake_search, list_engines=fake_list_engines),
    )
    tool = WebSearchTool(config=WebSearchConfig(provider="mst"))

    result = await tool.execute("nothing here")

    assert "no ready search engines" in result


@pytest.mark.asyncio
async def test_web_search_mst_prefers_search_async(monkeypatch) -> None:
    captured: dict[str, object] = {}

    def blocking_search(**_kwargs: object) -> dict[str, object]:
        raise AssertionError("blocking search must not run when search_async exists")

    async def fake_search_async(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": [{"title": "A", "url": "https://example.com/a", "snippet": "B"}]}

    monkeypatch.setitem(
        sys.modules,
        "mst",
        SimpleNamespace(
            search=blocking_search, search_async=fake_search_async, MSTError=_FakeMSTError,
        ),
    )
    tool = WebSearchTool(config=WebSearchConfig(
        provider="mst", mst_engines=["ddg"], mst_weights={"ddg": 2.0}, timeout=12,
    ))

    result = await tool.execute("q", count=4)

    assert captured["query"] == "q"
    assert captured["engines"] == ["ddg"]
    assert captured["weights"] == {"ddg": 2.0}
    assert captured["timeout"] == "12s"
    assert captured["limit"] == 4
    assert "proxy" not in captured
    assert "https://example.com/a" in result


@pytest.mark.asyncio
async def test_web_search_mst_async_no_results_is_not_an_error(monkeypatch) -> None:
    def unused_search(**_kwargs: object) -> dict[str, object]:
        return {}

    async def fake_search_async(**_kwargs: object) -> dict[str, object]:
        raise _FakeMSTError("no_results")

    monkeypatch.setitem(
        sys.modules,
        "mst",
        SimpleNamespace(
            search=unused_search, search_async=fake_search_async, MSTError=_FakeMSTError,
        ),
    )
    tool = WebSearchTool(config=WebSearchConfig(provider="mst"))

    assert await tool.execute("nothing here") == "No results for: nothing here"


@pytest.mark.asyncio
async def test_web_search_mst_legacy_search_stays_off_event_loop(monkeypatch) -> None:
    captured: dict[str, object] = {}

    def fake_search(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        captured["thread"] = threading.get_ident()
        return {"results": [{"title": "T", "url": "https://example.com", "snippet": "S"}]}

    monkeypatch.setitem(
        sys.modules, "mst", SimpleNamespace(search=fake_search, MSTError=_FakeMSTError),
    )
    tool = WebSearchTool(config=WebSearchConfig(
        provider="mst", mst_engines=["ddg"], mst_weights={"ddg": 2.0}, timeout=15,
    ))

    result = await tool.execute("q", count=3)

    assert captured["query"] == "q"
    assert captured["engines"] == ["ddg"]
    assert captured["weights"] == {"ddg": 2.0}
    assert captured["timeout"] == "15s"
    assert captured["limit"] == 3
    assert "proxy" not in captured
    assert captured["thread"] != threading.get_ident()
    assert "https://example.com" in result


@pytest.mark.asyncio
async def test_web_search_mst_ignores_non_object_env_weights(monkeypatch) -> None:
    captured: dict[str, object] = {}

    def fake_search(**kwargs: object) -> dict[str, object]:
        captured.update(kwargs)
        return {"results": []}

    monkeypatch.setitem(
        sys.modules, "mst", SimpleNamespace(search=fake_search, MSTError=_FakeMSTError),
    )
    monkeypatch.setenv("MST_WEIGHTS", "[1, 2]")
    tool = WebSearchTool(config=WebSearchConfig(provider="mst"))

    assert await tool.execute("q") == "No results for: q"
    assert captured["weights"] is None
