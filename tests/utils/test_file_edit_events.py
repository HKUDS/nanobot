from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from sys import getsizeof

import pytest

from nanobot.agent.tools.apply_patch import ApplyPatchTool
from nanobot.agent.tools.filesystem import WriteFileTool
from nanobot.utils.file_edit_events import (
    FileDiff,
    FileEditResult,
    TurnFileEditBaselines,
    build_file_edit_end_event,
    build_file_edit_start_event,
    build_unified_diff_payload,
    prepare_file_edit_trackers,
)


def _write_tool(workspace: Path) -> WriteFileTool:
    return WriteFileTool(workspace=workspace)


def _patch_tool(workspace: Path) -> ApplyPatchTool:
    return ApplyPatchTool(workspace=workspace)


def _finish_write(tmp_path: Path, turn: TurnFileEditBaselines, name: str, content: str) -> dict:
    [tracker] = prepare_file_edit_trackers(
        call_id="write", tool_name="write_file", tool=_write_tool(tmp_path), workspace=tmp_path,
        params={"path": name, "content": content},
    )
    tracker.target.write(content)
    return build_file_edit_end_event(tracker, baselines=turn)


def test_turn_diff_baseline_recovery_and_budget_limits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    recovery_dir = tmp_path / "recovery"
    recovery_dir.mkdir()
    turn = TurnFileEditBaselines()
    path = "file.txt"
    initial = "original\n"
    (recovery_dir / path).write_text(initial, encoding="utf-8")
    binary = _finish_write(recovery_dir, turn, path, "\0")
    assert binary["binary"] and binary["turn_diff"] is None
    restored = _finish_write(recovery_dir, turn, path, initial)
    assert restored["binary"]
    assert restored["turn_diff"] == {"added": 0, "deleted": 0}
    changed = _finish_write(recovery_dir, turn, path, "final\n")
    assert changed["turn_diff"] == {"added": 1, "deleted": 1, "diff": changed["diff"]}

    for limit in ("_MAX_TURN_BASELINE_BYTES", "_MAX_TURN_BASELINE_FILES"):
        case_dir = tmp_path / f"budget_{limit}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(
                f"nanobot.utils.file_edit_events.{limit}",
                getsizeof("") if limit.endswith("BYTES") else 1,
            )
            budget_turn = TurnFileEditBaselines()
            assert "turn_diff" not in _finish_write(case_dir, budget_turn, "tracked.txt", "one\n"), limit
            _finish_write(case_dir, budget_turn, "overflow.txt", "other\n")
            repeated = _finish_write(case_dir, budget_turn, "overflow.txt", "new\n")
            assert repeated["turn_diff"] is None, limit
            assert repeated["added"] == repeated["deleted"] == 1, limit
            assert "-other" in repeated["diff"]["text"], limit
            kept = _finish_write(case_dir, budget_turn, "tracked.txt", "one\ntwo\n")
            assert (kept["turn_diff"]["added"], kept["turn_diff"]["deleted"]) == (2, 0), limit


def test_file_diff_counting_crlf_and_repeated_line_edits() -> None:
    diff = FileDiff.from_text("a\nb\nc\n", "a\nB\nc\nd\n")
    assert (diff.added, diff.deleted) == (2, 1)

    crlf_diff = FileDiff.from_text("a\r\nb\r\n", "a\nb\nc\n")
    assert (crlf_diff.added, crlf_diff.deleted) == (1, 0)

    new_crlf_diff = FileDiff.from_text("", "a\r\nb\r\n")
    assert (new_crlf_diff.added, new_crlf_diff.deleted) == (2, 0)

    edit_cases = [
        ("old\n", "new\n", (1, 1)),
        ("", "new\n", (1, 0)),
        ("old\n", "", (0, 1)),
    ]
    for position in (0, 3000, 6000):
        prefix = "same\n" * position
        suffix = "same\n" * (6000 - position)
        for before_text, after_text, expected in edit_cases:
            repeated_diff = FileDiff.from_text(prefix + before_text + suffix, prefix + after_text + suffix)
            assert (repeated_diff.added, repeated_diff.deleted) == expected, (position, before_text, after_text)

    middle = "same,0\n" * 6000
    before = "obsolete,1\n" + middle + "obsolete,2\n"
    after = "current,1\n" + middle + "current,2\n"
    sparse_diff = FileDiff.from_text(before, after)
    assert (sparse_diff.added, sparse_diff.deleted) == (2, 2)
    payload = build_unified_diff_payload(before, after)
    assert payload is not None and not payload["truncated"]
    body = payload["text"].splitlines()[2:]
    assert sum(line.startswith("@@") for line in body) == 2
    assert sum(line.startswith("+") for line in body) == 2
    assert sum(line.startswith("-") for line in body) == 2
    assert body.count(" same,0") == 6


def test_unified_diff_payload_ranges_grouping_and_truncation() -> None:
    empty_range_cases = [
        ("", "new\n", "@@ -0,0 +1 @@\n+new"),
        ("old\n", "", "@@ -1 +0,0 @@\n-old"),
        ("keep\n", "keep\nnew\n", "@@ -1,0 +2 @@\n+new"),
        ("keep\nold\n", "keep\n", "@@ -2 +1,0 @@\n-old"),
    ]
    for before, after, expected in empty_range_cases:
        payload = build_unified_diff_payload(before, after, context_lines=0)
        assert payload is not None, (before, after)
        assert payload["text"] == "--- before\n+++ after\n" + expected, (before, after)

    for gap in (0, 5, 6, 7):
        middle = "".join(f"keep {i}\n" for i in range(gap))
        payload = build_unified_diff_payload("old\n" + middle + "old\n", "new\n" + middle + "new\n")
        assert payload is not None, gap
        assert payload["text"].count("@@ -") == (2 if gap > 6 else 1), gap

    large_before = "\n".join(f"old {i}" for i in range(12))
    large_after = "\n".join(f"new {i}" for i in range(12))
    truncated_diff = build_unified_diff_payload(large_before, large_after, context_lines=0, max_lines=5)
    assert truncated_diff is not None
    assert truncated_diff["truncated"] is True
    assert "hunks" not in truncated_diff
    body_lines = [
        line for line in truncated_diff["text"].splitlines()
        if line.startswith((" ", "+", "-")) and not line.startswith(("+++", "---"))
    ]
    assert len(body_lines) == 5

    clipped = build_unified_diff_payload(
        "old line\nkeep this\n", "new line\nkeep this\n", max_line_chars=3,
    )
    assert clipped == {
        "format": "unified",
        "context": 3,
        "truncated": True,
        "text": "--- before\n+++ after\n@@ -1,2 +1,2 @@\n+new\n-old\n kee",
    }

    hunk_limit_cases = [
        (2, "", True),
        (3, "\n@@ -3,0 +3 @@\n+new last", True),
        (4, "\n@@ -3 +3 @@\n+new last\n-old last", False),
    ]
    for max_lines, expected_tail, truncated in hunk_limit_cases:
        payload = build_unified_diff_payload(
            "old first\nkeep\nold last\n",
            "new first\nkeep\nnew last\n",
            context_lines=0,
            max_lines=max_lines,
        )
        assert payload == {
            "format": "unified",
            "context": 0,
            "truncated": truncated,
            "text": "--- before\n+++ after\n@@ -1 +1 @@\n+new first\n-old first" + expected_tail,
        }, max_lines


def test_file_edit_result_and_write_file_lifecycle_events(tmp_path: Path) -> None:
    result = FileEditResult("Patch applied", {tmp_path: FileDiff.from_text("old", "new")})
    assert type(deepcopy(result)) is str
    assert json.loads(json.dumps({"content": result})) == {"content": "Patch applied"}
    assert result.file_diffs

    case_dir = tmp_path / "write_lifecycle"
    case_dir.mkdir()
    target = case_dir / "notes.txt"
    target.write_text("old\nkeep\n", encoding="utf-8")
    params = {"path": "notes.txt", "content": "new\nkeep\nextra\n"}
    [tracker] = prepare_file_edit_trackers(
        call_id="call-write",
        tool_name="write_file",
        tool=_write_tool(case_dir),
        workspace=case_dir,
        params=params,
    )
    start = build_file_edit_start_event(tracker)
    assert start == {
        "version": 1,
        "call_id": "call-write",
        "tool": "write_file",
        "path": "notes.txt",
        "absolute_path": (case_dir / "notes.txt").resolve().as_posix(),
        "phase": "start",
        "added": 0,
        "deleted": 0,
        "approximate": True,
        "status": "editing",
    }

    target.write_text("new\nkeep\nextra\n", encoding="utf-8")
    end = build_file_edit_end_event(tracker)
    assert end["phase"] == "end"
    assert end["status"] == "done"
    assert end["approximate"] is False
    assert (end["added"], end["deleted"]) == (2, 1)
    assert end["diff"]["format"] == "unified"
    assert "hunks" not in end["diff"]
    diff_text = end["diff"]["text"]
    assert "--- notes.txt" in diff_text
    assert "+++ notes.txt" in diff_text
    assert "@@ " in diff_text
    assert "-old" in diff_text
    assert "+new" in diff_text
    assert "+extra" in diff_text


@pytest.mark.asyncio
async def test_apply_patch_creation_and_snapshot_recomputation(tmp_path: Path) -> None:
    for changed_state in ("before", "after"):
        case_dir = tmp_path / f"changed_{changed_state}"
        case_dir.mkdir()
        target = case_dir / "notes.txt"
        target.write_text("old\n", encoding="utf-8")
        tool = _patch_tool(case_dir)
        params = {"edits": [{"path": "notes.txt", "action": "replace", "old_text": "old", "new_text": "new"}]}
        [tracker] = prepare_file_edit_trackers(
            call_id="call-edit", tool_name="apply_patch", tool=tool, workspace=case_dir, params=params,
        )
        if changed_state == "before":
            target.write_text("old\nexternal\n", encoding="utf-8")
        result = await tool.execute(**params)
        assert isinstance(result, FileEditResult), changed_state
        if changed_state == "after":
            target.write_text("new\nexternal\n", encoding="utf-8")
        event = build_file_edit_end_event(tracker, diff=result.file_diffs[target.resolve()])
        assert (event["added"], event["deleted"]) == (2, 1), changed_state
        assert "+external" in event["diff"]["text"], changed_state

    creation_cases = [
        (None, "", "create"),
        (None, "hello\n", "create"),
        ("", "hello\n", None),
    ]
    for idx, (before, content, operation) in enumerate(creation_cases):
        case_dir = tmp_path / f"create_{idx}"
        case_dir.mkdir()
        target = case_dir / "new.txt"
        if before is not None:
            target.write_text(before, encoding="utf-8")
        tool = _patch_tool(case_dir)
        params = {"edits": [{"path": "new.txt", "action": "add", "new_text": content}]}
        [tracker] = prepare_file_edit_trackers(
            call_id="call-create", tool_name="apply_patch", tool=tool, workspace=case_dir,
            params=params,
        )
        await tool.execute(**params)
        assert target.read_text(encoding="utf-8") == content, idx
        event = build_file_edit_end_event(tracker)
        assert event.get("operation") == operation, idx
        assert (event["added"], event["deleted"]) == (int(bool(content)), 0), idx
        if content:
            assert "+hello" in event["diff"]["text"], idx
        else:
            assert "diff" not in event, idx


def test_binary_and_oversized_snapshots_are_reported_without_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    bin_dir = tmp_path / "binary_edit"
    bin_dir.mkdir()
    bin_target = bin_dir / "data.bin"
    bin_target.write_bytes(b"\x00\x01before")
    [bin_tracker] = prepare_file_edit_trackers(
        call_id="call-bin",
        tool_name="apply_patch",
        tool=_patch_tool(bin_dir),
        workspace=bin_dir,
        params={"edits": [{"path": "data.bin", "action": "replace", "old_text": "before", "new_text": "after"}]},
    )
    bin_target.write_bytes(b"\x00\x01after")
    bin_event = build_file_edit_end_event(bin_tracker)
    assert bin_event["binary"] is True
    assert (bin_event["added"], bin_event["deleted"]) == (0, 0)
    assert "diff" not in bin_event

    for label, before in (("binary", b"\x00\x01before"), ("oversized", b"text\n" * 20)):
        case_dir = tmp_path / f"unavailable_{label}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.utils.file_edit_events._MAX_SNAPSHOT_BYTES", 64)
            target = case_dir / "data.bin"
            target.write_bytes(before)
            [tracker] = prepare_file_edit_trackers(
                call_id="call-bin",
                tool_name="write_file",
                tool=_write_tool(case_dir),
                workspace=case_dir,
                params={"path": "data.bin", "content": "after\n"},
            )
            target.write_text("after\n", encoding="utf-8")
            turn = TurnFileEditBaselines()
            event = build_file_edit_end_event(tracker, baselines=turn)
            assert event["binary"] is True, label
            assert (event["added"], event["deleted"]) == (0, 0), label
            assert "diff" not in event and event["turn_diff"] is None, label
            repeated = _finish_write(case_dir, turn, "data.bin", "new\n")
            assert repeated["turn_diff"] is None, label
            assert "+new" in repeated["diff"]["text"], label

    large_dir = tmp_path / "oversized_after"
    large_dir.mkdir()
    large_target = large_dir / "large.txt"
    [large_tracker] = prepare_file_edit_trackers(
        call_id="call-large",
        tool_name="write_file",
        tool=_write_tool(large_dir),
        workspace=large_dir,
        params={"path": "large.txt", "content": "x"},
    )
    large_target.write_text("x" * (2 * 1024 * 1024 + 1), encoding="utf-8")
    large_event = build_file_edit_end_event(large_tracker)
    assert large_event["binary"] is True
    assert large_event["added"] == 0
    assert large_event["deleted"] == 0
    assert "diff" not in large_event


def test_tracker_preparation_for_patch_paths_dry_run_untracked_and_denied_targets(tmp_path: Path) -> None:
    multi_dir = tmp_path / "multi"
    (multi_dir / "src").mkdir(parents=True)
    existing = multi_dir / "src" / "existing.py"
    existing.write_text("old\nkeep\n", encoding="utf-8")
    edits = [
        {"path": "src/new.py", "action": "add", "new_text": "fresh"},
        {"path": "src/existing.py", "action": "replace", "old_text": "old", "new_text": "new"},
    ]
    trackers = prepare_file_edit_trackers(
        call_id="call-patch",
        tool_name="apply_patch",
        tool=_patch_tool(multi_dir),
        workspace=multi_dir,
        params={"edits": edits},
    )
    assert [tracker.display_path for tracker in trackers] == ["src/new.py", "src/existing.py"]
    (multi_dir / "src" / "new.py").write_text("fresh\n", encoding="utf-8")
    existing.write_text("new\nkeep\n", encoding="utf-8")
    events = [build_file_edit_end_event(tracker) for tracker in trackers]
    by_path = {event["path"]: event for event in events}
    assert (by_path["src/new.py"]["added"], by_path["src/new.py"]["deleted"]) == (1, 0)
    assert (by_path["src/existing.py"]["added"], by_path["src/existing.py"]["deleted"]) == (1, 1)
    assert by_path["src/new.py"]["diff"]["format"] == "unified"
    assert by_path["src/existing.py"]["diff"]["format"] == "unified"

    norm_dir = tmp_path / "norm"
    norm_dir.mkdir()
    (norm_dir / "file.txt").write_text("old\n", encoding="utf-8")
    norm_trackers = prepare_file_edit_trackers(
        call_id="call-patch",
        tool_name="apply_patch",
        tool=_patch_tool(norm_dir),
        workspace=norm_dir,
        params={
            "edits": [
                {"path": " file.txt ", "action": "replace", "old_text": "old", "new_text": "new"},
                {"path": "bad\0.txt", "action": "add", "new_text": "ignored"},
            ],
        },
    )
    assert [tracker.display_path for tracker in norm_trackers] == ["file.txt"]
    assert norm_trackers[0].path == (norm_dir / "file.txt").resolve()

    dry_dir = tmp_path / "dry"
    dry_dir.mkdir()
    (dry_dir / "file.txt").write_text("old\n", encoding="utf-8")
    assert prepare_file_edit_trackers(
        call_id="call-patch",
        tool_name="apply_patch",
        tool=_patch_tool(dry_dir),
        workspace=dry_dir,
        params={
            "dry_run": True,
            "edits": [
                {"path": "file.txt", "action": "replace", "old_text": "old", "new_text": "new"},
            ],
        },
    ) == []

    untracked_dir = tmp_path / "untracked"
    untracked_dir.mkdir()
    assert prepare_file_edit_trackers(
        call_id="call-exec",
        tool_name="exec",
        tool=None,
        workspace=untracked_dir,
        params={"path": "created-by-shell.txt"},
    ) == []

    denied_root = tmp_path / "denied"
    workspace = denied_root / "workspace"
    workspace.mkdir(parents=True)
    (denied_root / "outside.txt").write_text("private", encoding="utf-8")
    tool = WriteFileTool(workspace=workspace, allowed_dir=workspace)
    assert prepare_file_edit_trackers(
        call_id="denied",
        tool_name="write_file",
        tool=tool,
        workspace=workspace,
        params={"path": "../outside.txt", "content": "new"},
    ) == []


@pytest.mark.asyncio
async def test_apply_patch_create_delete_and_move_emit_structured_file_edit_events(tmp_path: Path) -> None:
    src = tmp_path / "old.py"
    src.write_text("alpha = 1\nbeta = 2\n", encoding="utf-8")
    obsolete = tmp_path / "obsolete.py"
    obsolete.write_text("unused = True\n", encoding="utf-8")
    tool = _patch_tool(tmp_path)
    params = {
        "edits": [
            {"path": "old.py", "action": "move", "to_path": "new.py"},
            {"path": "obsolete.py", "action": "delete"},
            {"path": "fresh.py", "action": "create", "new_text": "fresh = 1"},
        ],
    }
    trackers = prepare_file_edit_trackers(
        call_id="call-lifecycle",
        tool_name="apply_patch",
        tool=tool,
        workspace=tmp_path,
        params=params,
    )
    assert [tracker.display_path for tracker in trackers] == ["old.py", "new.py", "obsolete.py", "fresh.py"]
    result = await tool.execute(**params)
    assert isinstance(result, FileEditResult)
    events = {
        event["path"]: event
        for event in (
            build_file_edit_end_event(tracker, diff=result.file_diffs.get(tracker.path))
            for tracker in trackers
        )
    }
    assert events["old.py"]["operation"] == "delete"
    assert (events["old.py"]["added"], events["old.py"]["deleted"]) == (0, 2)
    assert events["new.py"]["operation"] == "create"
    assert (events["new.py"]["added"], events["new.py"]["deleted"]) == (2, 0)
    assert events["obsolete.py"]["operation"] == "delete"
    assert (events["obsolete.py"]["added"], events["obsolete.py"]["deleted"]) == (0, 1)
    assert events["fresh.py"]["operation"] == "create"
    assert (events["fresh.py"]["added"], events["fresh.py"]["deleted"]) == (1, 0)
