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
from nanobot.execution.files import FileContent, WritableFile, commit_file_edits
from nanobot.utils.file_edit_events import FileDiff, FileEditResult, display_file_edit_path

_CLOSEST_MATCH_MAX_CHARS = 512_000
_CLOSEST_MATCH_MAX_LINES = 20_000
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
    missing = f"old_text not found in {path}"
    if (
        len(norm_content) > _CLOSEST_MATCH_MAX_CHARS
        or len(norm_old) > _CLOSEST_MATCH_SNIPPET_LIMIT * _CLOSEST_MATCH_LINE_CHARS
        or norm_content.count("\n") > _CLOSEST_MATCH_MAX_LINES
    ):
        return missing
    needle = norm_old.removesuffix("\n")
    win_len = needle.count("\n") + 1
    if not needle or win_len > _CLOSEST_MATCH_SNIPPET_LIMIT:
        return missing
    file_lines = norm_content.split("\n")
    best_score = 0.0
    best_start = 0
    for idx in range(len(file_lines) - win_len + 1):
        candidate = file_lines[idx] if win_len == 1 else "\n".join(file_lines[idx : idx + win_len])
        score = fuzz.ratio(needle, candidate, score_cutoff=max(best_score, _CLOSEST_MATCH_MIN_SCORE))
        if score > best_score:
            best_score = score
            best_start = idx

    if not best_score:
        return missing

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
                path=StringSchema("File path, relative to workspace or absolute."),
                action=StringSchema(
                    "add appends or creates; create requires absence; delete removes the whole file; move renames.",
                    enum=["replace", "add", "create", "delete", "move"],
                ),
                to_path=StringSchema("New path for move.", nullable=True),
                old_text=StringSchema("Unique exact match for replace.", nullable=True),
                new_text=StringSchema("For replace, add or create.", nullable=True),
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
        return "Default tool for code edits, including multi-file changes. Use replace with empty new_text to remove lines."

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
                elif action == "create":
                    yield self._files.create_target(path)
                else:
                    yield self._files.edit_target(path)
            except (OSError, RuntimeError, ValueError):
                pass
            if action == "move":
                try:
                    to_path = _validate_patch_path(edit.get("to_path"), field="to_path")
                    yield self._files.create_target(to_path)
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

            originals: dict[WritableFile, FileContent | None] = {}
            state: dict[WritableFile, FileContent | None] = {}

            def load(target: WritableFile, raw_path: str) -> FileContent | None:
                if target not in state:
                    try:
                        originals[target] = state[target] = target.read_for_edit()
                    except UnicodeDecodeError as exc:
                        raise _PatchError(f"file is not UTF-8 text: {raw_path}") from exc
                return state[target]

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

                if action in ("create", "add"):
                    if _has_value(edit.get("old_text")) or _has_value(edit.get("to_path")):
                        raise _PatchError(f"{action} does not accept old_text or to_path: {path}")
                    new_text = edit.get("new_text")
                    if not isinstance(new_text, str):
                        raise _PatchError(f"new_text required for {action}: {path}")
                    target = self._files.create_target(path) if action == "create" else self._files.edit_target(path)
                    current = load(target, path)
                    if action == "create" and current is not None:
                        raise _PatchError(f"file to create already exists: {path}")
                    existing = current.text if current else ""
                    norm_content = existing.replace("\r\n", "\n")
                    norm_new = new_text.replace("\r\n", "\n")
                    if norm_content and norm_new and not norm_content.endswith("\n") and not norm_new.startswith("\n"):
                        norm_content += "\n"
                    updated = norm_content + norm_new
                    if updated and not updated.endswith("\n"):
                        updated += "\n"
                    use_crlf = "\r\n" in existing or (current is None and "\r\n" in new_text)
                    state[target] = FileContent(
                        updated.replace("\n", "\r\n") if use_crlf else updated, current.mode if current else None,
                    )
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
                    norm_content = current.text.replace("\r\n", "\n")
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
                    state[target] = FileContent(
                        updated.replace("\n", "\r\n") if "\r\n" in current.text else updated, current.mode,
                    )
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
                    state[target] = None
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
                dst_target = self._files.create_target(to_path)
                if src_target.path == dst_target.path:
                    raise _PatchError(f"move source and destination are the same: {path}")
                src_content = load(src_target, path)
                if src_content is None:
                    raise _PatchError(f"file to move does not exist: {path}")
                if load(dst_target, to_path) is not None:
                    raise _PatchError(f"move destination already exists: {to_path}")
                state[src_target] = None
                state[dst_target] = src_content

            changes = {target: value for target, value in state.items() if originals[target] != value}
            diffs: dict[Path, FileDiff] = {}
            summaries: list[str] = []
            for target, final in changes.items():
                original = originals[target]
                display_path = display_file_edit_path(target.path, self._files.display_workspace)
                action_name = "delete" if final is None else "add" if original is None else "update"
                diff = FileDiff.from_text(original.text if original else "", final.text if final else "")
                diffs[target.path] = diff
                stats = f" (+{diff.added}/-{diff.deleted})" if diff.added or diff.deleted else ""
                summaries.append(f"- {action_name} {display_path}{stats}")

            summary_body = "\n".join(summaries) if summaries else "- no changes"
            if dry_run:
                return f"Patch dry-run succeeded:\n{summary_body}"

            commit_file_edits(originals, changes)
            for target in changes:
                self._file_states.record_write(target.path)
            return FileEditResult(
                f"Patch applied:\n{summary_body}",
                diffs,
            )
        except PermissionError as exc:
            return ToolResult.error(f"Error: {exc}")
        except Exception as exc:
            return ToolResult.error(f"Error applying patch: {exc}")
