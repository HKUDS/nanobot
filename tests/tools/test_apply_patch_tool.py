from __future__ import annotations

import asyncio
import os
import stat

import pytest

from nanobot.agent.tools.apply_patch import ApplyPatchTool
from nanobot.execution.files import WritableFile


def test_apply_patch_add_replace_line_endings_and_chaining(tmp_path):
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

    utils = tmp_path / "utils.py"
    utils.write_text("def unused():\n    pass\ndef used():\n    return 1\n")
    res_del = asyncio.run(tool.execute(edits=[{
        "path": "utils.py", "action": "delete", "old_text": "def unused():\n    pass\n",
    }]))
    assert "does not accept old_text" in res_del
    assert utils.read_text() == "def unused():\n    pass\ndef used():\n    return 1\n"

    res_unknown = asyncio.run(tool.execute(edits=[{
        "path": "utils.py", "action": "truncate", "new_text": "",
    }]))
    assert "unknown action: truncate" in res_unknown

    repeated = tmp_path / "repeated.txt"
    repeated.write_text("target\nmiddle\ntarget\n")
    res_amb = asyncio.run(tool.execute(edits=[{
        "path": "repeated.txt", "action": "replace", "old_text": "target", "new_text": "changed",
    }]))
    assert "old_text appears multiple times" in res_amb
    assert "lines 1, 3" in res_amb
    assert repeated.read_text() == "target\nmiddle\ntarget\n"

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

    missing_path = asyncio.run(tool.execute(edits=[{"action": "add", "new_text": "x"}]))
    missing_action = asyncio.run(tool.execute(edits=[{"path": "x.txt", "new_text": "x"}]))
    non_object = asyncio.run(tool.execute(edits=["not an object"]))  # type: ignore[list-item]
    assert "path required for edit" in missing_path
    assert "action required for edit: x.txt" in missing_action
    assert "each edit must be an object" in non_object

    first = tmp_path / "first.txt"
    first.write_text("before\n")
    res_missing = asyncio.run(tool.execute(edits=[
        {"path": "first.txt", "action": "replace", "old_text": "before", "new_text": "after"},
        {"path": "missing.txt", "action": "replace", "old_text": "remove me", "new_text": "removed"},
    ]))
    assert "file to update does not exist: missing.txt" in res_missing
    assert first.read_text() == "before\n"


def test_apply_patch_workspace_and_directory_access_boundaries(tmp_path, monkeypatch):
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


def test_apply_patch_create_delete_move_and_chaining(tmp_path):
    from nanobot.agent.tools.file_state import FileStates

    states = FileStates()
    tool = ApplyPatchTool(workspace=tmp_path, allowed_dir=tmp_path, file_states=states)

    # create new file, empty file, CRLF file, and reject existing
    res_create = asyncio.run(tool.execute(edits=[
        {"path": "pkg/constants.py", "action": "create", "new_text": "VERSION = '1.0'"},
        {"path": "pkg/__init__.py", "action": "create", "new_text": ""},
        {"path": "pkg/win.txt", "action": "create", "new_text": "a\r\nb"},
    ]))
    assert "add pkg/constants.py" in res_create
    assert (tmp_path / "pkg/constants.py").read_text() == "VERSION = '1.0'\n"
    assert (tmp_path / "pkg/__init__.py").read_text() == ""
    assert (tmp_path / "pkg/win.txt").read_bytes() == b"a\r\nb\r\n"

    res_exists = asyncio.run(tool.execute(edits=[
        {"path": "pkg/constants.py", "action": "create", "new_text": "VERSION = '2.0'"},
    ]))
    assert getattr(res_exists, "is_error", False)
    assert "file to create already exists" in res_exists

    # move + chained replace + delete in one atomic batch, invalidating FileStates
    legacy = tmp_path / "pkg/legacy.py"
    legacy.write_text("def greet():\n    return 'old'\n")
    obsolete = tmp_path / "pkg/obsolete.py"
    obsolete.write_text("OBSOLETE = True\n")
    states.record_read(legacy, content_hash="h1", result="read")
    states.record_read(obsolete, content_hash="h2", result="read")

    res_refactor = asyncio.run(tool.execute(edits=[
        {"path": "pkg/legacy.py", "action": "move", "to_path": "pkg/utils/helpers.py"},
        {
            "path": "pkg/utils/helpers.py", "action": "replace",
            "old_text": "return 'old'", "new_text": "return 'new'",
        },
        {"path": "pkg/obsolete.py", "action": "delete"},
    ]))
    assert res_refactor.startswith("Patch applied:\n")
    assert "delete pkg/legacy.py" in res_refactor
    assert "add pkg/utils/helpers.py" in res_refactor
    assert "delete pkg/obsolete.py" in res_refactor
    assert not legacy.exists()
    assert not obsolete.exists()
    assert (tmp_path / "pkg/utils/helpers.py").read_text() == "def greet():\n    return 'new'\n"
    assert states.get(legacy) is None
    assert states.get(obsolete) is None

    # swap two files atomically in one edits batch
    a = tmp_path / "a.txt"
    b = tmp_path / "b.txt"
    a.write_text("AAA\n")
    b.write_text("BBB\n")
    res_swap = asyncio.run(tool.execute(edits=[
        {"path": "a.txt", "action": "move", "to_path": "swap.tmp"},
        {"path": "b.txt", "action": "move", "to_path": "a.txt"},
        {"path": "swap.tmp", "action": "move", "to_path": "b.txt"},
    ]))
    assert res_swap.startswith("Patch applied:\n")
    assert a.read_text() == "BBB\n"
    assert b.read_text() == "AAA\n"
    assert not (tmp_path / "swap.tmp").exists()

    # error cases for delete and move
    assert "file to delete does not exist" in asyncio.run(tool.execute(edits=[
        {"path": "missing.py", "action": "delete"},
    ]))
    assert "move destination already exists" in asyncio.run(tool.execute(edits=[
        {"path": "a.txt", "action": "move", "to_path": "b.txt"},
    ]))
    assert "move source and destination are the same" in asyncio.run(tool.execute(edits=[
        {"path": "a.txt", "action": "move", "to_path": "./a.txt"},
    ]))
    assert "to_path required for move" in asyncio.run(tool.execute(edits=[
        {"path": "a.txt", "action": "move"},
    ]))
    assert "Not a regular file" in asyncio.run(tool.execute(edits=[
        {"path": "pkg", "action": "delete"},
    ]))


@pytest.mark.parametrize("action", ["delete", "move", "create", "move_to_link"])
def test_apply_patch_does_not_follow_link_for_file_operations(tmp_path, action):
    tool = ApplyPatchTool(workspace=tmp_path, allowed_dir=tmp_path)
    real = tmp_path / "guide-v2.md"
    old = tmp_path / "guide-legacy.md"
    src = tmp_path / "other.md"
    src.write_text("other")
    if action in ("delete", "move"):
        real.write_text("keep")
    try:
        old.symlink_to(real.name)
    except OSError as exc:
        pytest.skip(f"Cannot create symlinks: {exc}")
    edit = {
        "delete": {"action": "delete", "path": old.name},
        "move": {"action": "move", "path": old.name, "to_path": "moved.md"},
        "create": {"action": "create", "path": old.name, "new_text": "new"},
        "move_to_link": {"action": "move", "path": src.name, "to_path": old.name},
    }[action]
    result = asyncio.run(tool.execute(edits=[edit]))
    assert old.is_symlink() and src.read_text() == "other"
    assert not (tmp_path / "moved.md").exists()
    if action in ("delete", "move"):
        assert real.read_text() == "keep"
    else:
        assert not real.exists()
    assert "symlink" in result.lower()
    assert all(target.path != real for target in tool.file_edit_targets({"edits": [edit]}))


@pytest.mark.skipif(os.name != "posix", reason="POSIX permission bits")
def test_apply_patch_permissions_follow_content_through_moves(tmp_path):
    private, script = tmp_path / "private", tmp_path / "script"
    private.write_text("draft")
    private.chmod(0o600)
    script.write_text("run")
    script.chmod(0o751)
    tool = ApplyPatchTool(workspace=tmp_path)
    result = asyncio.run(tool.execute(edits=[
        {"path": "private", "action": "move", "to_path": "temporary"},
        {"path": "script", "action": "move", "to_path": "private"},
        {"path": "temporary", "action": "move", "to_path": "notes"},
        {"path": "notes", "action": "replace", "old_text": "draft", "new_text": "final"},
    ]))
    assert result.startswith("Patch applied")
    notes = tmp_path / "notes"
    assert notes.read_text() == "final" and stat.S_IMODE(notes.stat().st_mode) == 0o600
    assert private.read_text() == "run" and stat.S_IMODE(private.stat().st_mode) == 0o751


def test_apply_patch_rolls_back_deletes_and_moves_on_commit_failure(tmp_path, monkeypatch):
    src = tmp_path / "src.py"
    src_bytes = b"def keep():\r\n    return 1\r\n"
    src.write_bytes(src_bytes)
    gone = tmp_path / "gone.py"
    gone_bytes = b"TEMP = 1\n"
    gone.write_bytes(gone_bytes)
    if os.name == "posix":
        src.chmod(0o751)
        gone.chmod(0o600)
    tool = ApplyPatchTool(workspace=tmp_path)

    original_write = WritableFile.write

    def _fail_write(target, *args, **kwargs):
        if target.path == (tmp_path / "dst.py").resolve():
            raise OSError("disk full on move destination")
        return original_write(target, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(WritableFile, "write", _fail_write)
        result = asyncio.run(tool.execute(edits=[
            {"path": "gone.py", "action": "delete"},
            {"path": "src.py", "action": "move", "to_path": "dst.py"},
        ]))

    assert getattr(result, "is_error", False)
    assert "disk full on move destination" in result
    assert src.read_bytes() == src_bytes
    assert gone.read_bytes() == gone_bytes
    assert not (tmp_path / "dst.py").exists()
    if os.name == "posix":
        assert stat.S_IMODE(src.stat().st_mode) == 0o751
        assert stat.S_IMODE(gone.stat().st_mode) == 0o600

    # Failure during second unlink restores the first deleted file
    second = tmp_path / "second.py"
    second.write_bytes(b"SECOND = 2\n")
    original_unlink = WritableFile.unlink

    def _fail_second_unlink(target):
        if target.path == second.resolve():
            raise OSError("unlink denied")
        return original_unlink(target)

    with monkeypatch.context() as mp:
        mp.setattr(WritableFile, "unlink", _fail_second_unlink)
        result2 = asyncio.run(tool.execute(edits=[
            {"path": "gone.py", "action": "delete"},
            {"path": "second.py", "action": "delete"},
        ]))

    assert getattr(result2, "is_error", False)
    assert "unlink denied" in result2
    assert gone.read_bytes() == gone_bytes
    assert second.read_bytes() == b"SECOND = 2\n"


def test_apply_patch_closest_match_diagnostic_on_stale_old_text(tmp_path):
    target = tmp_path / "service.py"
    target.write_text(
        "def alpha():\n    return 1\n\n"
        "def compute_total(items, tax_rate=0.08):\n"
        "    subtotal = sum(item.price for item in items)\n"
        "    return round(subtotal * (1 + tax_rate), 2)\n",
        encoding="utf-8",
    )
    tool = ApplyPatchTool(workspace=tmp_path)
    result = asyncio.run(tool.execute(edits=[{
        "path": "service.py",
        "action": "replace",
        "old_text": "def compute_total(items, tax_rate=0.05):\n    subtotal = sum(item.price for item in items)\n    return subtotal * (1 + tax_rate)",
        "new_text": "def compute_total(items, tax_rate=0.10):\n    return 0.0",
    }]))
    assert getattr(result, "is_error", False)
    assert "old_text not found in service.py" in result
    assert "Closest match (lines" in result
    assert "4| def compute_total(items, tax_rate=0.08):" in result


def test_apply_patch_locates_stale_line_near_end_of_long_file_without_replacing(tmp_path):
    text = "PRICE = 1\n" * 2700 + "RETAIL_MARGIN = 31   # percent\n"
    path = tmp_path / "pricing.py"
    path.write_text(text)
    result = asyncio.run(ApplyPatchTool(workspace=tmp_path).execute(edits=[{
        "path": path.name, "action": "replace",
        "old_text": "RETAIL_MARGIN = 31  # percent", "new_text": "RETAIL_MARGIN = 32",
    }]))
    assert "2701| RETAIL_MARGIN = 31   # percent" in result
    assert path.read_text() == text
