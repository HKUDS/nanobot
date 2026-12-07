from __future__ import annotations

import asyncio

from nanobot.agent.tools.apply_patch import ApplyPatchTool
from nanobot.execution.files import WritableFile


def test_apply_patch_add_replace_line_endings_and_chaining(tmp_path):
    # 1. Replace preserves final newline style (none, LF, CRLF)
    for idx, ending in enumerate([b"", b"\n", b"\r\n"]):
        case_dir = tmp_path / f"ending_{idx}"
        case_dir.mkdir()
        target = case_dir / "calc.py"
        header = b"def calc(a, b):" + (ending or b"\n")
        target.write_bytes(header + b"    return a + b" + ending)
        tool = ApplyPatchTool(workspace=case_dir)
        result = asyncio.run(tool.execute(edits=[{
            "path": "calc.py", "action": "replace",
            "old_text": "    return a + b", "new_text": "    return a - b",
        }]))
        assert "update calc.py" in result
        assert target.read_bytes() == header + b"    return a - b" + ending

    # 2. Add new file, preserve trailing blank lines, and append to existing file
    add_dir = tmp_path / "add_ops"
    add_dir.mkdir()
    tool = ApplyPatchTool(workspace=add_dir)

    res1 = asyncio.run(tool.execute(edits=[{"path": "config.py", "action": "add", "new_text": "DEBUG = True"}]))
    assert "add config.py" in res1
    assert (add_dir / "config.py").read_text() == "DEBUG = True\n"

    res2 = asyncio.run(tool.execute(edits=[{"path": "notes.txt", "action": "add", "new_text": "one\n\n"}]))
    assert "add notes.txt" in res2
    assert (add_dir / "notes.txt").read_text() == "one\n\n"

    log_target = add_dir / "log.py"
    log_target.write_text("import logging\n\nlogger = logging.getLogger(__name__)\n")
    res3 = asyncio.run(tool.execute(edits=[{
        "path": "log.py", "action": "add", "new_text": "def debug(msg):\n    logger.debug(msg)",
    }]))
    assert "update log.py" in res3
    assert log_target.read_text() == (
        "import logging\n\nlogger = logging.getLogger(__name__)\ndef debug(msg):\n    logger.debug(msg)\n"
    )

    # 3. Add separates existing file without final newline (with/without leading newline, and CRLF)
    for idx, new_text in enumerate(["beta", "\nbeta"]):
        case_dir = tmp_path / f"sep_{idx}"
        case_dir.mkdir()
        target = case_dir / "notes.txt"
        target.write_text("alpha", encoding="utf-8")
        result = asyncio.run(ApplyPatchTool(workspace=case_dir).execute(
            edits=[{"path": "notes.txt", "action": "add", "new_text": new_text}]
        ))
        assert "update notes.txt" in result
        assert target.read_text(encoding="utf-8") == "alpha\nbeta\n"

    crlf_dir = tmp_path / "add_crlf"
    crlf_dir.mkdir()
    crlf_target = crlf_dir / "notes.txt"
    crlf_target.write_bytes(b"alpha\r\nbravo")
    res_crlf = asyncio.run(ApplyPatchTool(workspace=crlf_dir).execute(
        edits=[{"path": "notes.txt", "action": "add", "new_text": "charlie"}]
    ))
    assert "update notes.txt" in res_crlf
    assert crlf_target.read_bytes() == b"alpha\r\nbravo\r\ncharlie\r\n"

    # 4. Chained replace sees text added by an earlier edit in the same batch
    for idx, original in enumerate([None, b"", b"alpha\r\nbravo"]):
        case_dir = tmp_path / f"chain_{idx}"
        case_dir.mkdir()
        target = case_dir / "notes.txt"
        if original is not None:
            target.write_bytes(original)
        result = asyncio.run(ApplyPatchTool(workspace=case_dir).execute(edits=[
            {"path": "notes.txt", "action": "add", "new_text": "charlie"},
            {"path": "./notes.txt", "action": "replace", "old_text": "charlie", "new_text": "delta"},
        ]))
        assert result.startswith("Patch applied:\n")
        assert result.count("notes.txt") == 1
        assert f"{'add' if original is None else 'update'} notes.txt" in result
        assert target.read_bytes() == (b"alpha\r\nbravo\r\ndelta\r\n" if original else b"delta\n")

    # 5. Batch edit across multiple files
    batch_dir = tmp_path / "batch"
    batch_dir.mkdir()
    a = batch_dir / "a.py"
    a.write_text("X = 1\n")
    b = batch_dir / "b.py"
    b.write_text("from a import X\nprint(X)\n")
    res_batch = asyncio.run(ApplyPatchTool(workspace=batch_dir).execute(edits=[
        {"path": "a.py", "action": "replace", "old_text": "X = 1", "new_text": "Y = 1"},
        {"path": "b.py", "action": "replace", "old_text": "from a import X", "new_text": "from a import Y"},
    ]))
    assert "update a.py" in res_batch
    assert "update b.py" in res_batch
    assert a.read_text() == "Y = 1\n"
    assert b.read_text() == "from a import Y\nprint(X)\n"


def test_apply_patch_validation_dry_run_and_error_handling(tmp_path):
    tool = ApplyPatchTool(workspace=tmp_path)

    # 1. Rejects unknown delete action without modifying file
    utils = tmp_path / "utils.py"
    utils.write_text("def unused():\n    pass\ndef used():\n    return 1\n")
    res_del = asyncio.run(tool.execute(edits=[{
        "path": "utils.py", "action": "delete", "old_text": "def unused():\n    pass\n",
    }]))
    assert "unknown action: delete" in res_del
    assert utils.read_text() == "def unused():\n    pass\ndef used():\n    return 1\n"

    # 2. Rejects ambiguous old_text without modifying file
    repeated = tmp_path / "repeated.txt"
    repeated.write_text("target\nmiddle\ntarget\n")
    res_amb = asyncio.run(tool.execute(edits=[{
        "path": "repeated.txt", "action": "replace", "old_text": "target", "new_text": "changed",
    }]))
    assert "old_text appears multiple times" in res_amb
    assert repeated.read_text() == "target\nmiddle\ntarget\n"

    # 3. Dry run validates without writing
    dry = tmp_path / "dry.txt"
    dry.write_text("before\n")
    res_dry = asyncio.run(tool.execute(
        edits=[
            {"path": "dry.txt", "action": "replace", "old_text": "before", "new_text": "after"},
            {"path": "added.txt", "action": "add", "new_text": "new"},
        ],
        dry_run=True,
    ))
    assert "Patch dry-run succeeded" in res_dry
    assert dry.read_text() == "before\n"
    assert not (tmp_path / "added.txt").exists()

    # 4. Reports invalid edit shapes
    missing_path = asyncio.run(tool.execute(edits=[{"action": "add", "new_text": "x"}]))
    missing_action = asyncio.run(tool.execute(edits=[{"path": "x.txt", "new_text": "x"}]))
    non_object = asyncio.run(tool.execute(edits=["not an object"]))  # type: ignore[list-item]
    assert "path required for edit" in missing_path
    assert "action required for edit: x.txt" in missing_action
    assert "each edit must be an object" in non_object

    # 5. Preflight rejects missing later file without partial write
    first = tmp_path / "first.txt"
    first.write_text("before\n")
    res_missing = asyncio.run(tool.execute(edits=[
        {"path": "first.txt", "action": "replace", "old_text": "before", "new_text": "after"},
        {"path": "missing.txt", "action": "replace", "old_text": "remove me", "new_text": "removed"},
    ]))
    assert "file to update does not exist: missing.txt" in res_missing
    assert first.read_text() == "before\n"


def test_apply_patch_workspace_and_directory_access_boundaries(tmp_path, monkeypatch):
    # 1. Unrestricted allows absolute and parent paths
    u_base = tmp_path / "unrestricted"
    u_ws, u_out = u_base / "workspace", u_base / "outside"
    u_ws.mkdir(parents=True)
    u_out.mkdir(parents=True)
    abs_target = u_out / "absolute.txt"
    parent_target = u_out / "parent.txt"
    u_tool = ApplyPatchTool(workspace=u_ws, restrict_to_workspace=False)
    assert "Patch applied" in asyncio.run(u_tool.execute(edits=[{
        "path": str(abs_target), "action": "add", "new_text": "absolute",
    }]))
    assert "Patch applied" in asyncio.run(u_tool.execute(edits=[{
        "path": "../outside/parent.txt", "action": "add", "new_text": "parent",
    }]))
    assert abs_target.read_text() == "absolute\n"
    assert parent_target.read_text() == "parent\n"

    # 2. Restricted rejects absolute and parent paths outside allowed_dir
    r_base = tmp_path / "restricted"
    r_ws, r_out = r_base / "workspace", r_base / "outside"
    r_ws.mkdir(parents=True)
    r_out.mkdir(parents=True)
    r_tool = ApplyPatchTool(workspace=r_ws, allowed_dir=r_ws)
    assert "outside allowed directory" in asyncio.run(r_tool.execute(edits=[{
        "path": str(r_out / "absolute.txt"), "action": "add", "new_text": "nope",
    }]))
    assert "outside allowed directory" in asyncio.run(r_tool.execute(edits=[{
        "path": "../outside/parent.txt", "action": "add", "new_text": "nope",
    }]))
    assert not (r_out / "absolute.txt").exists()
    assert not (r_out / "parent.txt").exists()

    # 3. Legacy extra_allowed_dirs are read-only
    skills = r_base / "skills"
    skills.mkdir()
    skill_file = skills / "demo.md"
    skill_file.write_text("before\n", encoding="utf-8")
    ro_tool = ApplyPatchTool(workspace=r_ws, allowed_dir=r_ws, extra_allowed_dirs=[skills])
    res_ro = asyncio.run(ro_tool.execute(edits=[{
        "path": str(skill_file), "action": "replace", "old_text": "before", "new_text": "after",
    }]))
    assert "outside allowed directory" in res_ro
    assert skill_file.read_text(encoding="utf-8") == "before\n"

    # 4. Media directory is read-only by default
    media = r_base / "media"
    media.mkdir()
    media_file = media / "demo.md"
    media_file.write_text("before\n", encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", r_base / "config.json")
        res_media = asyncio.run(r_tool.execute(edits=[{
            "path": str(media_file), "action": "replace", "old_text": "before", "new_text": "after",
        }]))
    assert "outside allowed directory" in res_media
    assert media_file.read_text(encoding="utf-8") == "before\n"

    # 5. Explicit extra_write_allowed_dirs permits writes while restricted
    writable = r_base / "writable"
    writable.mkdir()
    writable_target = writable / "allowed.txt"
    rw_tool = ApplyPatchTool(workspace=r_ws, allowed_dir=r_ws, extra_write_allowed_dirs=[writable])
    res_rw = asyncio.run(rw_tool.execute(edits=[{
        "path": str(writable_target), "action": "add", "new_text": "allowed",
    }]))
    assert "Patch applied" in res_rw
    assert writable_target.read_text(encoding="utf-8") == "allowed\n"


def test_apply_patch_edits_rolls_back_when_later_write_fails(tmp_path, monkeypatch):
    for first_exists in (True, False):
        case_dir = tmp_path / f"rollback_{first_exists}"
        case_dir.mkdir()
        first = case_dir / "first.txt"
        first_original = b"before\r\nfirst tail"
        if first_exists:
            first.write_bytes(first_original)
        second = case_dir / "second.txt"
        second_original = b"before\r\nsecond tail"
        second.write_bytes(second_original)
        tool = ApplyPatchTool(workspace=case_dir)
        write = WritableFile.write
        failed = False

        def _fail_second_write(target, *args, _second=second, _write=write, **kwargs):
            nonlocal failed
            _write(target, *args, **kwargs)
            if target.path == _second.resolve() and not failed:
                failed = True
                raise OSError("injected second write failure")

        with monkeypatch.context() as mp:
            mp.setattr(WritableFile, "write", _fail_second_write)
            result = asyncio.run(tool.execute(edits=[
                {"path": "first.txt", "action": "add", "new_text": "after"},
                {"path": "second.txt", "action": "replace", "old_text": "before", "new_text": "after"},
            ]))

        assert failed
        assert getattr(result, "is_error", False)
        assert "Error applying patch: injected second write failure" in result
        if first_exists:
            assert first.read_bytes() == first_original
        else:
            assert not first.exists()
        assert second.read_bytes() == second_original
