import os
from pathlib import Path

import pytest

from nanobot.agent.tools.apply_patch import ApplyPatchTool
from nanobot.agent.tools.file_state import file_read_context
from nanobot.agent.tools.filesystem import ListDirTool, ReadFileTool, WriteFileTool
from nanobot.execution.files import WorkspaceFiles
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    build_workspace_scope,
    reset_workspace_scope,
)


async def test_file_tools_treat_runtime_memory_state_as_read_only(tmp_path):
    for access_mode in ("restricted", "full"):
        case_dir = tmp_path / access_mode
        agent_workspace = case_dir / "agent"
        project = agent_workspace if access_mode == "restricted" else case_dir / "project"
        (project / "memory").mkdir(parents=True)
        (agent_workspace / "memory").mkdir(parents=True, exist_ok=True)

        read = ReadFileTool(workspace=agent_workspace)
        write = WriteFileTool(workspace=agent_workspace)
        patch = ApplyPatchTool(workspace=agent_workspace)
        token = bind_workspace_scope(build_workspace_scope(project, access_mode))
        try:
            for name in ("history.jsonl", ".cursor", ".dream_cursor"):
                file = agent_workspace / "memory" / name
                file.write_text("original runtime state", encoding="utf-8")
                path = file.relative_to(project).as_posix() if project == agent_workspace else str(file)
                assert "original runtime state" in await read.execute(path=path), (access_mode, name)
                results = (
                    await write.execute(path=path, content="changed"),
                    await patch.execute(edits=[{
                        "path": path, "action": "replace", "old_text": "original runtime state", "new_text": "changed",
                    }]),
                    await patch.execute(edits=[{"path": path, "action": "add", "new_text": "changed"}]),
                )
                assert all(
                    result.is_error and "managed by the runtime" in result for result in results
                ), (access_mode, name)
                assert file.read_text(encoding="utf-8") == "original runtime state"

            for path in ("memory/MEMORY.md", "memory/wiki/topic.md"):
                await write.execute(path=path, content="Editable notes")
                assert (project / path).read_text(encoding="utf-8") == "Editable notes"
            if project != agent_workspace:
                # Protection belongs to the agent's state, not to every file with the same name.
                await write.execute(path="memory/.cursor", content="Project-specific cursor")
                assert (project / "memory" / ".cursor").read_text(encoding="utf-8") == "Project-specific cursor"
        finally:
            reset_workspace_scope(token)


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="requires a POSIX named pipe")
async def test_file_mutation_rejects_named_pipe_without_opening_it(tmp_path, monkeypatch):
    open_file = Path.open
    for operation in ("write", "patch"):
        case_dir = tmp_path / operation
        case_dir.mkdir()
        pipe = (case_dir / "pipe").resolve()
        os.mkfifo(pipe)

        def reject_blocking_open(path, *args, pipe=pipe, **kwargs):
            if path == pipe:
                raise AssertionError("Opening a named pipe can block the agent")
            return open_file(path, *args, **kwargs)

        with monkeypatch.context() as mp:
            mp.setattr(Path, "open", reject_blocking_open)
            if operation == "write":
                result = await WriteFileTool(workspace=case_dir, allowed_dir=case_dir).execute(
                    path="pipe", content="hello",
                )
            else:
                result = await ApplyPatchTool(workspace=case_dir, allowed_dir=case_dir).execute(
                    edits=[{"path": "pipe", "action": "add", "new_text": "hello"}],
                )

        assert result.is_error, operation
        assert "Not a regular file: pipe" in result, operation


@pytest.mark.skipif(not hasattr(os, "O_NOFOLLOW"), reason="requires no-follow file opens")
async def test_file_mutation_does_not_follow_a_symlink_swapped_in_after_authorization(
    tmp_path, monkeypatch,
):
    authorize = WorkspaceFiles.edit_target
    for operation in ("write", "patch"):
        case_dir = tmp_path / operation
        workspace = (case_dir / "workspace").resolve()
        workspace.mkdir(parents=True)
        inside = workspace / "inside.txt"
        outside = case_dir / "private.txt"
        inside.write_text("before", encoding="utf-8")
        outside.write_text("private", encoding="utf-8")

        def swap_after_authorize(files, path, inside=inside, outside=outside):
            target = authorize(files, path)
            inside.unlink()
            inside.symlink_to(outside)
            return target

        with monkeypatch.context() as mp:
            mp.setattr(WorkspaceFiles, "edit_target", swap_after_authorize)
            if operation == "write":
                result = await WriteFileTool(workspace=workspace, allowed_dir=workspace).execute(
                    path="inside.txt", content="changed",
                )
            else:
                result = await ApplyPatchTool(workspace=workspace, allowed_dir=workspace).execute(
                    edits=[{"path": "inside.txt", "action": "add", "new_text": "changed"}],
                )

        assert result.is_error, operation
        assert outside.read_text(encoding="utf-8") == "private", operation


@pytest.mark.asyncio
async def test_file_mutation_exact_grant_and_newline_preservation(tmp_path):
    # Exact edit grant does not list sibling files and allows adding the approved file
    grant_dir = tmp_path / "grant"
    workspace = grant_dir / "workspace"
    workspace.mkdir(parents=True)
    outside = grant_dir / "outside"
    outside.mkdir()
    target = outside / "approved.txt"
    (outside / "approved-secret.txt").write_text("private", encoding="utf-8")
    tool = ApplyPatchTool(
        workspace=workspace, allowed_dir=workspace, extra_write_allowed_files=[target],
    )

    missing = await tool.execute(edits=[{
        "path": str(target), "action": "replace", "old_text": "old", "new_text": "new",
    }])
    assert "file to update does not exist" in missing
    assert "approved-secret.txt" not in missing
    assert not target.exists()

    created = await tool.execute(edits=[{"path": str(target), "action": "add", "new_text": "approved contents"}])
    assert not getattr(created, "is_error", False)
    assert target.read_text(encoding="utf-8") == "approved contents\n"

    # File creation preserves provided LF, CRLF, and CR newlines byte-for-byte
    for index, newline in enumerate(("\n", "\r\n", "\r")):
        case_dir = tmp_path / f"newline_{index}"
        case_dir.mkdir()
        script = case_dir / "nested" / "script.py"
        content = f"first = 1{newline}second = 2{newline}"
        result = await WriteFileTool(workspace=case_dir).execute(path=str(script), content=content)

        assert "Error" not in result, repr(newline)
        assert script.read_bytes() == content.encode("utf-8"), repr(newline)


class TestReadFileTool:

    @pytest.fixture()
    def tool(self, tmp_path):
        return ReadFileTool(workspace=tmp_path)

    @pytest.fixture()
    def sample_file(self, tmp_path):
        f = tmp_path / "sample.txt"
        f.write_text("\n".join(f"line {i}" for i in range(1, 21)), encoding="utf-8")
        return f

    @pytest.mark.asyncio
    async def test_read_pagination_dedup_builtin_json_ints_and_errors(self, tool, sample_file, tmp_path):
        from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result

        # Basic read has line numbers
        basic = await tool.execute(path=str(sample_file))
        assert "1| line 1" in basic
        assert "20| line 20" in basic

        # Offset and limit pagination
        paged = await tool.execute(path=str(sample_file), offset=5, limit=3)
        assert "5| line 5" in paged
        assert "7| line 7" in paged
        assert "8| line 8" not in paged
        assert "Use offset=8 to continue" in paged

        # Offset beyond end and end-of-file marker
        beyond = await tool.execute(path=str(sample_file), offset=999)
        assert "Error" in beyond
        assert "beyond end" in beyond
        eof = await tool.execute(path=str(sample_file), offset=1, limit=9999)
        assert "End of file" in eof

        # Empty file, not found, and missing path errors
        empty_file = tmp_path / "empty.txt"
        empty_file.write_text("", encoding="utf-8")
        assert "Empty file" in await tool.execute(path=str(empty_file))

        not_found = await tool.execute(path=str(tmp_path / "nope.txt"))
        assert "Error" in not_found
        assert "not found" in not_found
        assert await tool.execute() == "Error reading file: Unknown path"

        # Workspace-relative builtin skill read falls back to packaged skill
        builtin = await tool.execute(path="skills/weather/SKILL.md", limit=5)
        assert "Error" not in builtin
        assert "weather" in builtin.lower()

        # Force bypasses dedup within file_read_context
        dedup_target = tmp_path / "data.txt"
        dedup_target.write_text("alpha\n", encoding="utf-8")
        with file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(dedup_target))
        with file_read_context("read-2", lambda: {"read-1": first}):
            second = await tool.execute(path=str(dedup_target))
            forced = await tool.execute(path=str(dedup_target), force=True)
        assert "alpha" in first
        assert "unchanged" in second.lower()
        assert "alpha" in forced
        assert "unchanged" not in forced.lower()

        # Registry accepts JSON float-typed integers without mutating caller argument types
        int_path = tmp_path / "integer-offset.txt"
        int_path.write_text("first\nsecond\nthird\n", encoding="utf-8")
        registry = ToolRegistry()
        registry.register(ReadFileTool(workspace=tmp_path))
        for offset, limit in ((2.0, 1), (2, 1.0)):
            arguments = {"path": str(int_path), "offset": offset, "limit": limit}
            result = await registry.execute("read_file", arguments)
            assert not is_tool_error_result(result), (offset, limit)
            assert result.startswith("2| second\n"), (offset, limit)
            assert "Use offset=3 to continue" in result
            assert type(arguments["offset"]) is type(offset)
            assert type(arguments["limit"]) is type(limit)

    @pytest.mark.asyncio
    async def test_read_image_multimodal_and_oversized_file_guard(self, tool, tmp_path, monkeypatch):
        # Image file returns multimodal blocks
        img = tmp_path / "pixel.png"
        img.write_bytes(b"\x89PNG\r\n\x1a\nfake-png-data")
        img_result = await tool.execute(path=str(img))
        assert isinstance(img_result, list)
        assert img_result[0]["type"] == "image_url"
        assert img_result[0]["image_url"]["url"].startswith("data:image/png;base64,")
        assert img_result[0]["_meta"]["path"] == str(img)
        assert img_result[1] == {"type": "text", "text": f"(Image file: {img})"}

        # Oversized file is rejected before reading bytes
        huge = tmp_path / "huge.txt"
        with huge.open("wb") as stream:
            stream.truncate(ReadFileTool._MAX_FILE_SIZE_BYTES + 1)

        def fail_read_bytes(self):
            raise AssertionError("oversized file content should not be loaded")

        with monkeypatch.context() as mp:
            mp.setattr(type(huge), "read_bytes", fail_read_bytes)
            huge_result = await tool.execute(path=str(huge))

        assert "File too large to read" in huge_result
        assert "Maximum is 100 MiB" in huge_result

    @pytest.mark.asyncio
    async def test_read_char_budget_and_long_line_truncation(self, tool, tmp_path):
        # Char budget trims large multi-line files
        big = tmp_path / "big.txt"
        big.write_text("\n".join("x" * 110 for _ in range(2000)), encoding="utf-8")
        big_result = await tool.execute(path=str(big))
        assert len(big_result) <= ReadFileTool._MAX_CHARS + 500
        assert "Use offset=" in big_result

        # Oversized first line is explicitly truncated (with and without following lines)
        for index, following in enumerate(("", "\nsecond line")):
            case_dir = tmp_path / f"minified_{index}"
            case_dir.mkdir()
            case_tool = ReadFileTool(workspace=case_dir)
            f = case_dir / "minified.txt"
            original = "界" * (ReadFileTool._MAX_CHARS + 100) + "OMITTED" + following
            f.write_text(original, encoding="utf-8")

            with file_read_context("read-1", lambda: {}):
                first = await case_tool.execute(path=str(f), limit=1)

            assert first.startswith("1| 界"), repr(following)
            assert "OMITTED" not in first
            assert len(first) <= ReadFileTool._MAX_CHARS + 500
            assert "Line 1 truncated; its remaining characters are not shown" in first
            assert "Use exec" in first
            assert "column" not in case_tool.parameters["properties"]
            assert f.read_text(encoding="utf-8") == original

            with file_read_context("read-2", lambda: {"read-1": first}):
                repeated = await case_tool.execute(path=str(f), limit=1)
            assert "File unchanged" in repeated

            if following:
                assert "Use offset=2 to continue" in first
                with file_read_context("read-3", lambda: {"read-1": first}):
                    second = await case_tool.execute(path=str(f), offset=2, limit=1)
                assert "2| second line" in second
                assert "End of file" in second
            else:
                assert "End of file" in first
                assert "Use offset=" not in first

        # Long middle line advances cleanly to following content
        bundle = tmp_path / "bundle.txt"
        bundle.write_text("first\n" + "z" * (ReadFileTool._MAX_CHARS * 2) + "\nlast\n")
        first = await tool.execute(path=str(bundle))
        assert "Use offset=2 to continue" in first
        assert "truncated" not in first
        second = await tool.execute(path=str(bundle), offset=2)
        assert second.startswith("2| z")
        assert len(second) <= ReadFileTool._MAX_CHARS + 500
        assert "Line 2 truncated" in second
        assert "Use offset=3 to continue" in second
        third = await tool.execute(path=str(bundle), offset=3)
        assert "3| last" in third
        assert "End of file" in third

        # Line exactly fitting budget is not truncated
        exact = tmp_path / "exact.txt"
        line = "x" * (ReadFileTool._MAX_CHARS - len("1| "))
        exact.write_text(line + "\nlast")
        exact_first = await tool.execute(path=str(exact))
        assert exact_first.split("\n\n")[0] == "1| " + line
        assert "truncated" not in exact_first
        assert "Use offset=2 to continue" in exact_first


class TestListDirTool:

    @pytest.fixture()
    def tool(self, tmp_path):
        return ListDirTool(workspace=tmp_path)

    @pytest.fixture()
    def populated_dir(self, tmp_path):
        (tmp_path / "src").mkdir()
        (tmp_path / "src" / "main.py").write_text("pass")
        (tmp_path / "src" / "utils.py").write_text("pass")
        (tmp_path / "README.md").write_text("hi")
        (tmp_path / ".git").mkdir()
        (tmp_path / ".git" / "config").write_text("x")
        (tmp_path / "node_modules").mkdir()
        (tmp_path / "node_modules" / "pkg").mkdir()
        return tmp_path

    @pytest.mark.asyncio
    async def test_list_dir_basic_recursive_and_ignore_scope(self, tool, populated_dir, tmp_path):
        # Basic non-recursive listing
        basic = await tool.execute(path=str(populated_dir))
        assert "README.md" in basic
        assert "src" in basic
        assert ".git" not in basic
        assert "node_modules" not in basic

        # Recursive listing
        recursive = await tool.execute(path=str(populated_dir), recursive=True)
        normalized = recursive.replace("\\", "/")
        assert "src/main.py" in normalized
        assert "src/utils.py" in normalized
        assert "README.md" in recursive
        assert ".git" not in recursive
        assert "node_modules" not in recursive

        # Recursive ignores only descendants, even under an ignored-named ancestor like build/
        for index, relative_root in enumerate(("build", "build/project")):
            case_dir = tmp_path / f"ignore_{index}"
            root = case_dir / relative_root
            (root / "src").mkdir(parents=True)
            (root / "src" / "main.py").write_text("pass")
            (root / "README.md").write_text("hi")
            (root / ".git").mkdir()
            (root / ".git" / "config").write_text("ignored")
            (root / "src" / "node_modules").mkdir()
            (root / "src" / "node_modules" / "package.json").write_text("{}")

            scoped = await ListDirTool(workspace=case_dir).execute(path=str(root), recursive=True)
            assert set(scoped.replace("\\", "/").splitlines()) == {
                "README.md", "src/", "src/main.py",
            }, relative_root

    @pytest.mark.asyncio
    async def test_list_dir_truncation_empty_and_errors(self, tool, tmp_path):
        # Flat max_entries truncation
        flat_dir = tmp_path / "flat"
        flat_dir.mkdir()
        for i in range(10):
            (flat_dir / f"file_{i}.txt").write_text("x")
        truncated = await tool.execute(path=str(flat_dir), max_entries=3)
        assert "truncated" in truncated
        assert "3 of 10" in truncated

        # Recursive limit preserves sorted prefix and exact total excluding ignored dirs
        rec_dir = tmp_path / "rec"
        rec_dir.mkdir()
        (rec_dir / "z").mkdir()
        (rec_dir / "z" / "a.txt").touch()
        (rec_dir / "a").mkdir()
        (rec_dir / "a" / "z.txt").touch()
        (rec_dir / "b.txt").touch()
        (rec_dir / ".git").mkdir()
        (rec_dir / ".git" / "ignored").touch()

        rec_result = await ListDirTool(workspace=rec_dir).execute(
            path=".", recursive=True, max_entries=3
        )
        assert rec_result.replace("\\", "/").splitlines() == [
            "a/", "a/z.txt", "b.txt", "", "(truncated, showing first 3 of 5 entries)",
        ]

        # Empty dir, not found, and missing path errors
        empty = tmp_path / "empty"
        empty.mkdir()
        assert "empty" in (await tool.execute(path=str(empty))).lower()

        not_found = await tool.execute(path=str(tmp_path / "nope"))
        assert "Error" in not_found
        assert "not found" in not_found
        assert await tool.execute() == "Error listing directory: Unknown path"


class TestWorkspaceRestriction:

    @pytest.mark.asyncio
    async def test_read_workspace_restrictions_and_extra_dirs(self, tmp_path, monkeypatch):
        workspace = tmp_path / "ws"
        workspace.mkdir()
        ws_file = workspace / "README.md"
        ws_file.write_text("hello from workspace")
        outside = tmp_path / "outside"
        outside.mkdir()
        secret = outside / "secret.txt"
        secret.write_text("top secret")
        skills_dir = tmp_path / "skills"
        skill_file = skills_dir / "test_skill" / "SKILL.md"
        skill_file.parent.mkdir(parents=True)
        skill_file.write_text("# Test Skill\nDo something.")
        unrelated = tmp_path / "other"
        unrelated.mkdir()
        unrelated_secret = unrelated / "secret.txt"
        unrelated_secret.write_text("nope")
        media_dir = tmp_path / "media"
        media_dir.mkdir()
        media_file = media_dir / "photo.txt"
        media_file.write_text("shared media", encoding="utf-8")

        # Blocked outside workspace
        strict_tool = ReadFileTool(workspace=workspace, allowed_dir=workspace)
        blocked = await strict_tool.execute(path=str(secret))
        assert "Error" in blocked
        assert "outside" in blocked.lower()

        # Allowed with extra_read_allowed_dirs
        extra_read_tool = ReadFileTool(
            workspace=workspace, allowed_dir=workspace,
            extra_read_allowed_dirs=[skills_dir],
        )
        skill_res = await extra_read_tool.execute(path=str(skill_file))
        assert "Test Skill" in skill_res
        assert "Error" not in skill_res

        # Allowed in shared media dir
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
            media_res = await strict_tool.execute(path=str(media_file))
        assert "shared media" in media_res
        assert "Error" not in media_res

        # Legacy extra_allowed_dirs keeps unrelated dirs blocked and workspace readable
        legacy_tool = ReadFileTool(
            workspace=workspace, allowed_dir=workspace,
            extra_allowed_dirs=[skills_dir],
        )
        unrelated_res = await legacy_tool.execute(path=str(unrelated_secret))
        assert "Error" in unrelated_res
        assert "outside" in unrelated_res.lower()

        ws_res = await legacy_tool.execute(path=str(ws_file))
        assert "hello from workspace" in ws_res
        assert "Error" not in ws_res

    @pytest.mark.asyncio
    async def test_write_workspace_restrictions_and_extra_grants(self, tmp_path, monkeypatch):
        workspace = tmp_path / "ws"
        workspace.mkdir()
        media_dir = tmp_path / "media"
        media_dir.mkdir()
        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        writable = tmp_path / "writable"
        writable.mkdir()
        outside = tmp_path / "outside"
        outside.mkdir()
        allowed_file = outside / "allowed.txt"
        child_path = allowed_file / "child.txt"

        # Blocked in media dir by default
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
            media_write = await WriteFileTool(workspace=workspace, allowed_dir=workspace).execute(
                path=str(media_dir / "hack.txt"), content="pwned"
            )
        assert "Error" in media_write
        assert "outside" in media_write.lower()
        assert not (media_dir / "hack.txt").exists()

        # Legacy extra_allowed_dirs does not widen write
        legacy_write = await WriteFileTool(
            workspace=workspace, allowed_dir=workspace, extra_allowed_dirs=[skills_dir],
        ).execute(path=str(skills_dir / "hack.txt"), content="pwned")
        assert "Error" in legacy_write
        assert "outside" in legacy_write.lower()
        assert not (skills_dir / "hack.txt").exists()

        # Allowed with extra_write_allowed_dirs
        writable_res = await WriteFileTool(
            workspace=workspace, allowed_dir=workspace, extra_write_allowed_dirs=[writable],
        ).execute(path=str(writable / "ok.txt"), content="allowed")
        assert "Successfully wrote" in writable_res
        assert (writable / "ok.txt").read_text(encoding="utf-8") == "allowed"

        # extra_write_allowed_files allows only the exact file, not children beneath it
        exact_tool = WriteFileTool(
            workspace=workspace, allowed_dir=workspace, extra_write_allowed_files=[allowed_file],
        )
        exact = await exact_tool.execute(path=str(allowed_file), content="allowed")
        child = await exact_tool.execute(path=str(child_path), content="blocked")
        assert "Successfully wrote" in exact
        assert allowed_file.read_text(encoding="utf-8") == "allowed"
        assert "Error" in child
        assert "outside" in child.lower()
        assert not child_path.exists()


def _make_dir_link(link: Path, target: Path) -> None:
    import subprocess

    if os.name == "nt":
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            pytest.skip(result.stderr.strip() or result.stdout.strip())
        return
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"symlink creation unavailable: {exc}")


@pytest.mark.asyncio
async def test_linked_workspace_subdirs_cannot_escape_read_or_dream_write(tmp_path):
    from nanobot.agent.memory import MemoryStore
    from nanobot.agent.tools.context import ToolContext
    from nanobot.config.schema import ToolsConfig

    for subdir_parts in (("skills",), ("memory", "wiki")):
        case_dir = tmp_path / "_".join(subdir_parts)
        workspace = case_dir / "workspace"
        outside = case_dir / "outside"
        workspace.mkdir(parents=True)
        outside.mkdir(parents=True)
        secret = outside / "secret.txt"
        secret.write_text("TOP_SECRET_VALUE", encoding="utf-8")

        link = workspace.joinpath(*subdir_parts)
        link.parent.mkdir(parents=True, exist_ok=True)
        _make_dir_link(link, outside)
        try:
            ctx = ToolContext(
                config=ToolsConfig(restrict_to_workspace=True),
                workspace=str(workspace),
            )
            read_result = await ReadFileTool.create(ctx).execute(path=str(secret))
            assert read_result.is_error, subdir_parts
            assert "outside allowed directory" in read_result, subdir_parts
            assert "TOP_SECRET_VALUE" not in read_result

            list_result = await ListDirTool.create(ctx).execute(path=str(outside))
            assert list_result.is_error, subdir_parts
            assert "outside allowed directory" in list_result, subdir_parts

            dream_tools = MemoryStore(workspace).build_dream_tools()
            rel_write = "/".join((*subdir_parts, "pwned.txt"))
            write_result = await dream_tools.execute(
                "write_file",
                {"path": rel_write, "content": "pwned"},
            )
            assert "outside allowed directory" in write_result, subdir_parts
            assert not (outside / "pwned.txt").exists(), subdir_parts
        finally:
            if os.name == "nt":
                link.rmdir()
            else:
                link.unlink()


def test_authorize_read_path_rejects_resolved_device_target(tmp_path, monkeypatch):
    from pathlib import PurePosixPath

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    files = WorkspaceFiles(workspace=workspace, restrict_to_workspace=False)
    monkeypatch.setattr(files, "_read_path", lambda _path, **_kw: PurePosixPath("/dev/zero"))
    with pytest.raises(PermissionError, match="device path"):
        files.authorize_read_path("zero_link", preserve_unrestricted=True)
