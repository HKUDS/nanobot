from __future__ import annotations

from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import Any, cast

from rapidfuzz import fuzz

from nanobot.agent.tools.base import ToolResult, tool_parameters
from nanobot.agent.tools.filesystem import _WritableFsTool  # pyright: ignore[reportPrivateUsage]
from nanobot.agent.tools.schema import (
    ArraySchema,
    BooleanSchema,
    ObjectSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.execution.files import WritableFile, commit_file_edits
from nanobot.utils.file_edit_events import FileDiff, FileEditResult, display_file_edit_path

_CLOSEST_MATCH_MAX_LINES = 2500
_CLOSEST_MATCH_MIN_SCORE = 55.0
_CLOSEST_MATCH_SNIPPET_LIMIT = 14
_CLOSEST_MATCH_LINE_CHARS = 200
_DUPLICATE_LINE_LIMIT = 5


class _PatchError(ValueError):
    pass


def _validate_patch_path(path: object, *, field: str = "path") -> str:
    if not isinstance(path, str):
        raise _PatchError(f"{field} required for edit")
    normalized = path.strip()
    if not normalized:
        raise _PatchError(f"patch {field} cannot be empty")
    if "\0" in normalized:
        raise _PatchError(f"patch {field} contains a null byte: {path!r}")
    return normalized


def _has_value(value: object) -> bool:
    return value is not None and value != ""


def _closest_match_error(path: str, norm_content: str, norm_old: str) -> str:
    file_lines = norm_content.splitlines()
    needle_lines = norm_old.splitlines()
    win_len = len(needle_lines)
    if (
        not file_lines
        or not win_len
        or len(file_lines) > _CLOSEST_MATCH_MAX_LINES
        or win_len > len(file_lines)
    ):
        return f"old_text not found in {path}"

    needle_joined = "\n".join(needle_lines)
    best_score = 0.0
    best_start = 0
    for idx in range(len(file_lines) - win_len + 1):
        candidate = "\n".join(file_lines[idx : idx + win_len])
        score = fuzz.ratio(needle_joined, candidate)
        if score > best_score:
            best_score = score
            best_start = idx

    if best_score < _CLOSEST_MATCH_MIN_SCORE:
        return f"old_text not found in {path}"

    ctx_start = max(0, best_start - 1)
    ctx_end = min(len(file_lines), best_start + win_len + 1)
    if ctx_end - ctx_start > _CLOSEST_MATCH_SNIPPET_LIMIT:
        ctx_start = best_start
        ctx_end = min(len(file_lines), best_start + _CLOSEST_MATCH_SNIPPET_LIMIT)
    snippet = "\n".join(
        f"{line_no}| {file_lines[line_no - 1][:_CLOSEST_MATCH_LINE_CHARS]}"
        for line_no in range(ctx_start + 1, ctx_end + 1)
    )
    return f"old_text not found in {path}. Closest match (lines {ctx_start + 1}-{ctx_end}):\n{snippet}"


def _duplicate_match_error(path: str, norm_content: str, norm_old: str, first_pos: int) -> str:
    lines: list[int] = [1 + norm_content.count("\n", 0, first_pos)]
    search_from = first_pos + 1
    has_more = False
    while True:
        found = norm_content.find(norm_old, search_from)
        if found < 0:
            break
        if len(lines) >= _DUPLICATE_LINE_LIMIT:
            has_more = True
            break
        lines.append(1 + norm_content.count("\n", 0, found))
        search_from = found + 1
    suffix = ", ..." if has_more else ""
    locations = ", ".join(str(line) for line in lines)
    return (
        f"old_text appears multiple times in {path} (lines {locations}{suffix}); "
        "include surrounding lines to match once"
    )


@tool_parameters(
    tool_parameters_schema(
        edits=ArraySchema(
            items=ObjectSchema(
                path=StringSchema(
                    "Path to the file to edit. Relative paths resolve against the "
                    "workspace; absolute paths and '..' obey the workspace access policy."
                ),
                action=StringSchema(
                    "replace updates a unique text match; add creates a file or appends to an existing one; "
                    "create creates a new file and fails if it exists; delete removes an existing file; "
                    "move renames or moves an existing file to to_path.",
                    enum=["replace", "add", "create", "delete", "move"],
                ),
                to_path=StringSchema(
                    "Destination path when action is move.",
                    nullable=True,
                ),
                old_text=StringSchema(
                    "Exact text occurring once in the file; required for replace.",
                    nullable=True,
                ),
                new_text=StringSchema(
                    "Text for replace, add, or create.",
                    nullable=True,
                ),
                required=["path", "action"],
            ),
            description="File edits, applied in order.",
            min_items=1,
            max_items=20,
        ),
        dry_run=BooleanSchema(
            description="Validate and summarize the patch without writing files.",
            default=False,
        ),
        required=["edits"],
    )
)
class ApplyPatchTool(_WritableFsTool):
    _scopes = {"core", "memory"}

    @property
    def name(self) -> str:
        return "apply_patch"

    @property
    def description(self) -> str:
        return (
            "Default tool for code edits, including multi-file changes, file creation, "
            "moves/renames, and deletions. For replacements, include enough surrounding text to match uniquely."
        )

    def _file_edit_paths(self, params: Mapping[str, object]) -> Iterator[str]:
        edits = params.get("edits")
        if params.get("dry_run") is True or not isinstance(edits, list):
            return
        for edit_obj in cast(list[object], edits):
            if not isinstance(edit_obj, dict):
                continue
            edit = cast(dict[str, object], edit_obj)
            try:
                yield _validate_patch_path(edit.get("path"))
            except _PatchError:
                continue
            if edit.get("action") == "move":
                try:
                    yield _validate_patch_path(edit.get("to_path"), field="to_path")
                except _PatchError:
                    continue

    def file_edit_targets(self, params: Mapping[str, object]) -> Iterator[WritableFile]:
        edits = params.get("edits")
        if params.get("dry_run") is True or not isinstance(edits, list):
            return
        for edit_obj in cast(list[object], edits):
            if not isinstance(edit_obj, dict):
                continue
            edit = cast(dict[str, object], edit_obj)
            action = edit.get("action")
            try:
                path = _validate_patch_path(edit.get("path"))
                if action in ("delete", "move"):
                    yield self._files.delete_target(path)
                else:
                    yield self._files.edit_target(path)
            except (OSError, RuntimeError, ValueError):
                pass
            if action == "move":
                try:
                    to_path = _validate_patch_path(edit.get("to_path"), field="to_path")
                    yield self._files.edit_target(to_path)
                except (OSError, RuntimeError, ValueError):
                    pass

    async def execute(
        self,
        edits: list[object] | None = None,
        dry_run: bool = False,
        **kwargs: Any,
    ) -> str:
        try:
            if not edits:
                raise _PatchError("must provide edits")

            originals: dict[Path, str | None] = {}
            state: dict[Path, str | None] = {}
            targets: dict[Path, WritableFile] = {}

            def load(target: WritableFile, raw_path: str) -> str | None:
                targets[target.path] = target
                if target.path not in state:
                    if target.exists():
                        try:
                            text = target.read_bytes().decode("utf-8")
                        except UnicodeDecodeError as exc:
                            raise _PatchError(f"file is not UTF-8 text: {raw_path}") from exc
                        originals[target.path] = text
                        state[target.path] = text
                    else:
                        originals[target.path] = None
                        state[target.path] = None
                return state[target.path]

            for edit_value in edits:
                if not isinstance(edit_value, dict):
                    raise _PatchError("each edit must be an object")
                edit = cast(dict[str, Any], edit_value)
                path = _validate_patch_path(edit.get("path"))
                action = edit.get("action")
                if not isinstance(action, str):
                    raise _PatchError(f"action required for edit: {path}")
                if action not in ("add", "create", "replace", "delete", "move"):
                    raise _PatchError(f"unknown action: {action}")

                if action == "create":
                    if _has_value(edit.get("old_text")) or _has_value(edit.get("to_path")):
                        raise _PatchError(f"create does not accept old_text or to_path: {path}")
                    new_text = edit.get("new_text")
                    if not isinstance(new_text, str):
                        raise _PatchError(f"new_text required for create: {path}")
                    target = self._files.edit_target(path)
                    if load(target, path) is not None:
                        raise _PatchError(f"file to create already exists: {path}")
                    norm_new = new_text.replace("\r\n", "\n")
                    updated = norm_new
                    if updated and not updated.endswith("\n"):
                        updated += "\n"
                    state[target.path] = updated.replace("\n", "\r\n") if "\r\n" in new_text else updated
                    continue

                if action == "add":
                    if _has_value(edit.get("old_text")) or _has_value(edit.get("to_path")):
                        raise _PatchError(f"add does not accept old_text or to_path: {path}")
                    new_text = edit.get("new_text")
                    if not isinstance(new_text, str):
                        raise _PatchError(f"new_text required for add: {path}")
                    target = self._files.edit_target(path)
                    current = load(target, path)
                    existing = current or ""
                    norm_content = existing.replace("\r\n", "\n")
                    norm_new = new_text.replace("\r\n", "\n")
                    if norm_content and norm_new and not norm_content.endswith("\n") and not norm_new.startswith("\n"):
                        norm_content += "\n"
                    updated = norm_content + norm_new
                    if updated and not updated.endswith("\n"):
                        updated += "\n"
                    use_crlf = "\r\n" in existing or (current is None and "\r\n" in new_text)
                    state[target.path] = updated.replace("\n", "\r\n") if use_crlf else updated
                    continue

                if action == "replace":
                    if _has_value(edit.get("to_path")):
                        raise _PatchError(f"replace does not accept to_path: {path}")
                    old_text = edit.get("old_text")
                    if not isinstance(old_text, str) or not old_text:
                        raise _PatchError(f"old_text required for replace: {path}")
                    new_text = edit.get("new_text")
                    if not isinstance(new_text, str):
                        raise _PatchError(f"new_text required for replace: {path}")
                    target = self._files.edit_target(path)
                    current = load(target, path)
                    if current is None:
                        raise _PatchError(f"file to update does not exist: {path}")
                    norm_content = current.replace("\r\n", "\n")
                    norm_old = old_text.replace("\r\n", "\n")
                    pos = norm_content.find(norm_old)
                    if pos < 0:
                        raise _PatchError(_closest_match_error(path, norm_content, norm_old))
                    if norm_content.find(norm_old, pos + 1) >= 0:
                        raise _PatchError(_duplicate_match_error(path, norm_content, norm_old, pos))
                    updated = (
                        norm_content[:pos]
                        + new_text.replace("\r\n", "\n")
                        + norm_content[pos + len(norm_old) :]
                    )
                    state[target.path] = updated.replace("\n", "\r\n") if "\r\n" in current else updated
                    continue

                if action == "delete":
                    if (
                        _has_value(edit.get("old_text"))
                        or _has_value(edit.get("new_text"))
                        or _has_value(edit.get("to_path"))
                    ):
                        raise _PatchError(
                            "delete removes the entire file and does not accept old_text, new_text, or to_path "
                            f"({path}); use action='replace' with new_text='' to remove lines inside a file"
                        )
                    target = self._files.delete_target(path)
                    if load(target, path) is None:
                        raise _PatchError(f"file to delete does not exist: {path}")
                    state[target.path] = None
                    continue

                # action == "move"
                if _has_value(edit.get("old_text")) or _has_value(edit.get("new_text")):
                    raise _PatchError(
                        f"move does not accept old_text or new_text ({path}); "
                        "chain a replace edit in edits to modify content"
                    )
                raw_to_path = edit.get("to_path")
                if raw_to_path is None:
                    raise _PatchError(f"to_path required for move: {path}")
                to_path = _validate_patch_path(raw_to_path, field="to_path")
                src_target = self._files.delete_target(path)
                dst_target = self._files.edit_target(to_path)
                if src_target.path == dst_target.path:
                    raise _PatchError(f"move source and destination are the same: {path}")
                src_content = load(src_target, path)
                if src_content is None:
                    raise _PatchError(f"file to move does not exist: {path}")
                if load(dst_target, to_path) is not None:
                    raise _PatchError(f"move destination already exists: {to_path}")
                state[src_target.path] = None
                state[dst_target.path] = src_content

            writes: dict[WritableFile, str] = {}
            deletes: list[WritableFile] = []
            diffs: dict[Path, FileDiff] = {}
            summaries: list[str] = []
            for resolved_path, final_content in state.items():
                original = originals[resolved_path]
                target = targets[resolved_path]
                if original is None and final_content is None:
                    continue
                display_path = display_file_edit_path(resolved_path, self._files.display_workspace)
                if final_content is None:
                    deletes.append(target)
                    diff = FileDiff.from_text(original or "", "")
                    diffs[resolved_path] = diff
                    stats = f" (+{diff.added}/-{diff.deleted})" if diff.added or diff.deleted else ""
                    summaries.append(f"- delete {display_path}{stats}")
                else:
                    writes[target] = final_content
                    action_name = "add" if original is None else "update"
                    diff = FileDiff.from_text(original or "", final_content)
                    diffs[resolved_path] = diff
                    stats = f" (+{diff.added}/-{diff.deleted})" if diff.added or diff.deleted else ""
                    summaries.append(f"- {action_name} {display_path}{stats}")

            summary_body = "\n".join(summaries) if summaries else "- no changes"
            if dry_run:
                return f"Patch dry-run succeeded:\n{summary_body}"

            commit_file_edits(writes, deletes)
            for target in (*writes, *deletes):
                self._file_states.record_write(target.path)
            return FileEditResult(
                f"Patch applied:\n{summary_body}",
                diffs,
            )
        except PermissionError as exc:
            return ToolResult.error(f"Error: {exc}")
        except Exception as exc:
            return ToolResult.error(f"Error applying patch: {exc}")
