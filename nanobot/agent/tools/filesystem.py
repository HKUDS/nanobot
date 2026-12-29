# pyright: reportPrivateUsage=false, reportUnusedFunction=false

import codecs
import hashlib
import mimetypes
from collections.abc import Iterator, Mapping
from copy import deepcopy
from pathlib import Path
from typing import Any, BinaryIO

from nanobot.agent.skill_metadata import BUILTIN_SKILLS_DIR
from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.file_state import FileStates, current_file_states
from nanobot.agent.tools.filesystem_config import FileToolsConfig
from nanobot.agent.tools.schema import (
    BooleanSchema,
    IntegerSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.config import paths
from nanobot.execution.files import NotRegularFileError, WorkspaceFiles, WritableFile
from nanobot.utils.helpers import build_image_content_blocks, detect_image_mime


def _plugin_skill_roots(workspace: Path, target: Path) -> tuple[Path, ...]:
    from nanobot.agent.plugins import enabled_agent_plugin_skill_dirs
    return enabled_agent_plugin_skill_dirs(workspace, requested_path=target)
_TEXT_EXTENSIONS = frozenset({".txt", ".md", ".csv", ".json", ".xml", ".svg", ".html", ".htm", ".log",
    ".yaml", ".yml", ".toml", ".ini", ".cfg"})

class _FsTool(Tool):
    config_key = "file"

    @classmethod
    def config_cls(cls): return FileToolsConfig

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool: return ctx.config.file.enable

    def __init__(self, workspace: Path | None = None, allowed_dir: Path | None = None,
        extra_allowed_dirs: list[Path] | None = None, extra_read_allowed_dirs: list[Path] | None = None,
        extra_write_allowed_dirs: list[Path] | None = None, extra_write_allowed_files: list[Path] | None = None,
        file_states: FileStates | None = None, restrict_to_workspace: bool | None = None,
        sandbox_restricts_workspace: bool = False, extra_read_allowed_files: list[Path] | None = None):
        self._files = WorkspaceFiles(workspace=workspace, allowed_dir=allowed_dir,
            extra_read_allowed_dirs=(*(extra_allowed_dirs or ()), *(extra_read_allowed_dirs or ())),
            extra_write_allowed_dirs=extra_write_allowed_dirs, extra_write_allowed_files=extra_write_allowed_files,
            restrict_to_workspace=restrict_to_workspace, sandbox_restricts_workspace=sandbox_restricts_workspace,
            extra_read_allowed_files=extra_read_allowed_files, builtin_skills=BUILTIN_SKILLS_DIR,
            skill_read_roots=_plugin_skill_roots)
        self._explicit_file_states = file_states
        self._fallback_file_states = FileStates()

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        workspace = Path(ctx.workspace)
        root = workspace.expanduser().resolve()
        restricted = ctx.config.restrict_to_workspace
        sandboxed = bool(ctx.config.exec.sandbox)
        return cls(workspace=workspace, allowed_dir=workspace if restricted or sandboxed else None,
            extra_read_allowed_dirs=[BUILTIN_SKILLS_DIR, root / "skills", paths.get_shared_skills_dir(),
            root / "memory" / "wiki"], extra_read_allowed_files=[root / "memory" / "history.jsonl"],
            restrict_to_workspace=restricted, sandbox_restricts_workspace=sandboxed)

    @property
    def _file_states(self) -> FileStates:
        return self._explicit_file_states if self._explicit_file_states is not None else current_file_states(self._fallback_file_states)

class _WritableFsTool(_FsTool):
    def file_edit_targets(self, params: Mapping[str, object]) -> Iterator[WritableFile]:
        if isinstance(path := params.get("path"), str) and path.strip():
            try:
                yield self._files.edit_target(path)
            except (OSError, RuntimeError, ValueError):
                pass

    @property
    def file_edit_workspace(self) -> Path | None: return self._files.display_workspace
_LINE_BREAKS = frozenset("\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029")

class _TextRange:
    def __init__(self, offset: int, limit: int, max_chars: int):
        self.offset = offset
        self.limit = limit
        self.max_chars = max_chars
        self.total = 0
        self.numbered: list[str] = []
        self.line_truncated = False
        self._output_chars = 0
        self._fragments: list[str] = []
        self._fragment_chars = 0
        self._stopped = False
        self._incomplete = False
        self._normalize_cr = False
        self._pending_cr = False

    def feed(self, text: str) -> None:
        if not text:
            return
        if self._normalize_cr:
            text = "\r" + text
        self._normalize_cr = text.endswith("\r")
        if self._normalize_cr:
            text = text[:-1]
        self._feed_normalized(text.replace("\r\n", "\n"))

    def _feed_normalized(self, text: str) -> None:
        if not text:
            return
        if self._pending_cr and text.startswith("\n"):
            text = text[1:]
        self._pending_cr = False
        if not text:
            return
        self._pending_cr = text.endswith("\r")
        self._incomplete = text[-1] not in _LINE_BREAKS
        parts = text.splitlines(keepends=True)
        completed = len(parts) - int(self._incomplete)
        if not self._stopped:
            first = max(0, self.offset - self.total - 1)
            last = min(len(parts), self.offset + self.limit - self.total - 1)
            for i in range(first, last):
                line_no = self.total + i + 1
                part = parts[i]
                if i < completed:
                    part = part[:-2] if part.endswith("\r\n") else part[:-1]
                self._accept(part, line_no, complete=i < completed)
                if self._stopped:
                    break
        self.total += completed

    def _accept(self, part: str, line_no: int, *, complete: bool) -> None:
        prefix = f"{line_no}| "
        separator = 1 if self.numbered else 0
        available = self.max_chars - self._output_chars - separator - len(prefix)
        if self._fragment_chars + len(part) > available:
            if not self.numbered:
                fragment = part[:max(0, available - self._fragment_chars)]
                self.numbered.append((prefix + "".join(self._fragments) + fragment)[:self.max_chars])
                self.line_truncated = True
            self._fragments.clear()
            self._stopped = True
            return
        if part:
            self._fragments.append(part)
            self._fragment_chars += len(part)
        if complete:
            line = prefix + "".join(self._fragments)
            self._output_chars += len(line) + separator
            self.numbered.append(line)
            self._fragments.clear()
            self._fragment_chars = 0
            if len(self.numbered) >= self.limit:
                self._stopped = True

    def finish(self) -> None:
        if self._normalize_cr:
            self._feed_normalized("\r")
        if self._incomplete:
            self.total += 1
            if not self._stopped and self.offset <= self.total < self.offset + self.limit:
                self._accept("", self.total, complete=True)

def _decode_error_message(error: UnicodeDecodeError, offset: int) -> str:
    start, end = offset + error.start, offset + error.end
    where = f'byte 0x{error.object[error.start]:02x} in position {start}' if end - start == 1 else f'bytes in position {start}-{end - 1}'
    return f"'{error.encoding}' codec can't decode {where}: {error.reason}"

@tool_parameters(
    tool_parameters_schema(
        path=StringSchema("The file path to read"),
        offset=IntegerSchema(
            description="1-based text or extracted-document line (default 1)",
            minimum=1,
        ),
        limit=IntegerSchema(
            description="Maximum lines to return (default 2000)",
            minimum=1,
        ),
        pages=StringSchema("PDF page number or range, e.g. '7' or '1-5' (max 20 pages)"),
        force=BooleanSchema(
            description="Return an unchanged range again",
            default=False,
        ),
        required=["path"],
    )
)
class ReadFileTool(_FsTool):
    _scopes = {"core", "memory"}
    _MAX_CHARS = 128_000
    _MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024
    _READ_CHUNK_SIZE = 64 * 1024
    _IMAGE_READ_CHUNK_SIZE = 1024 * 1024
    _DEFAULT_LIMIT = 2000
    _MAX_PDF_PAGES = 20

    @property
    def name(self) -> str: return "read_file"

    @property
    def description(self) -> str:
        return ("Read text, images, PDFs, and Office documents by path. "
            "Text is line-numbered; use offset/limit or pages for targeted ranges.")

    @property
    def read_only(self) -> bool: return True

    async def execute(self, path: str | None = None, offset: int = 1, limit: int | None = None,
        pages: str | None = None, force: bool = False, **kwargs: Any) -> Any:
        try:
            # JSON Schema accepts 2.0 as an integer; Python sequence indices do not.
            offset = int(offset)
            limit = int(limit) if limit is not None else None
            if not path:
                return ToolResult.error("Error reading file: Unknown path")
            try:
                source = self._files.read_file(path)
            except FileNotFoundError:
                return ToolResult.error(f"Error: File not found: {path}")
            fp = source.path
            if source.size > self._MAX_FILE_SIZE_BYTES:
                return self._file_too_large(source.size)
            suffix = fp.suffix.lower()
            if suffix == ".pdf":
                from nanobot.utils.document import PdfPageRangeError
                try:
                    extraction = source.pdf_pages(pages, max_pages=self._MAX_PDF_PAGES, max_chars=self._MAX_CHARS)
                except PdfPageRangeError as e:
                    return ToolResult.error(f"Error: Invalid page range '{pages}': {e!s}.")
                except Exception as e:
                    return ToolResult.error(f"Error reading PDF: {e}")
                if not extraction.text:
                    return f"(PDF has no extractable text: {source.path})"
                result = extraction.text
                if extraction.truncated:
                    result += (f"\n\n(Page {extraction.end_page + 1} was truncated; "
                        "the remaining text on this page is not shown.)")
                if extraction.end_page < extraction.total_pages - 1:
                    next_start = extraction.end_page + 2
                    next_end = min(extraction.end_page + 1 + self._MAX_PDF_PAGES, extraction.total_pages)
                    result += (f"\n\n(Showing pages {extraction.start_page + 1}-{extraction.end_page + 1} "
                        f"of {extraction.total_pages}. Use pages='{next_start}-{next_end}' to continue.)")
                return result
            if suffix in {".docx", ".xlsx", ".pptx"}:
                doc_offset, requested_limit, doc_source = max(1, offset), limit or self._DEFAULT_LIMIT, None
                try:
                    if (doc_source := source.document_lines()) is None:
                        return ToolResult.error(f"Error: Unsupported file format: {fp.suffix}")
                    numbered: list[str] = []
                    output_chars = total_seen = 0
                    end = doc_offset - 1
                    has_more = line_was_clipped = False
                    for line in doc_source.lines:
                        total_seen = line.extracted_line
                        if line.extracted_line < doc_offset:
                            continue
                        if len(numbered) >= requested_limit:
                            has_more = True
                            break
                        rendered, extra = f"{line.extracted_line}| {line.text}", 1 if numbered else 0
                        if output_chars + extra + len(rendered) > self._MAX_CHARS:
                            has_more = True
                            if numbered:
                                break
                            prefix = f"{line.extracted_line}| "
                            rendered = f"{prefix}{line.text[:max(0, self._MAX_CHARS - len(prefix) - 3)]}..."
                            line_was_clipped = True
                        numbered.append(rendered)
                        output_chars += extra + len(rendered)
                        end = line.extracted_line
                        if line_was_clipped:
                            break
                    if not numbered:
                        return (f"({fp.suffix.upper().lstrip('.')} has no extractable text: {fp})" if total_seen == 0
                            else ToolResult.error(f"Error: offset {doc_offset} is beyond end of extracted document ({total_seen} lines)"))
                    footer = (f"\n\n(Document text truncated at ~128K chars; line clipped. Use offset={end + 1} to continue.)"
                        if has_more and line_was_clipped
                        else f"\n\n(Showing extracted lines {doc_offset}-{end}. Use offset={end + 1} to continue.)"
                        if has_more else f"\n\n(End of document — {total_seen} extracted lines total)")
                    return "\n".join(numbered) + footer
                except Exception as e:
                    return ToolResult.error(f"Error reading {fp.suffix.upper()} file: {e!s}")
                finally:
                    if doc_source is not None:
                        doc_source.close()
            with source.open() as (stream, opened_size):
                if opened_size > self._MAX_FILE_SIZE_BYTES:
                    return self._file_too_large(opened_size)
                check_previous = not force
                while True:
                    if not (first := stream.read(min(max(16, self._READ_CHUNK_SIZE), self._MAX_FILE_SIZE_BYTES + 1))):
                        return f"(Empty file: {path})"
                    if len(first) > self._MAX_FILE_SIZE_BYTES:
                        return self._file_too_large(len(first))
                    mime = detect_image_mime(first) or mimetypes.guess_type(path)[0]
                    # Some providers reject the entire request if SVG is sent as an image.
                    if mime and mime.startswith("image/") and mime != "image/svg+xml":
                        chunks, bytes_read = [first], len(first)
                        chunk_size = min(self._IMAGE_READ_CHUNK_SIZE, max(self._READ_CHUNK_SIZE, source.open_size(stream) - bytes_read))
                        while chunk := stream.read(min(chunk_size, self._MAX_FILE_SIZE_BYTES + 1 - bytes_read)):
                            bytes_read += len(chunk)
                            if bytes_read > self._MAX_FILE_SIZE_BYTES:
                                return self._file_too_large(bytes_read)
                            chunks.append(chunk)
                        raw = b"".join(chunks)
                        del chunks
                        return build_image_content_blocks(raw, mime, str(fp), f"(Image file: {path})")
                    if (previous_hash := (self._file_states.visible_read_hash(fp, offset=offset, limit=limit) if check_previous else None)) is None:
                        return self._read_text(stream, first, fp, path, mime, offset, limit)
                    digest, bytes_read = hashlib.sha256(first), len(first)
                    while chunk := stream.read(min(self._READ_CHUNK_SIZE, self._MAX_FILE_SIZE_BYTES + 1 - bytes_read)):
                        bytes_read += len(chunk)
                        if bytes_read > self._MAX_FILE_SIZE_BYTES:
                            return self._file_too_large(bytes_read)
                        digest.update(chunk)
                    if digest.hexdigest() == previous_hash:
                        return f"[File unchanged since last read: {path}]"
                    stream.seek(0)
                    check_previous = False
        except NotRegularFileError:
            return ToolResult.error(f"Error: Not a file: {path}")
        except PermissionError as e:
            return ToolResult.error(f"Error: {e}")
        except Exception as e:
            return ToolResult.error(f"Error reading file: {e}")

    def _file_too_large(self, size: int) -> str:
        return ToolResult.error(f"Error: File too large to read ({size / (1024 * 1024):.1f} MiB). "
            f"Maximum is {self._MAX_FILE_SIZE_BYTES // (1024 * 1024)} MiB.")

    def _read_text(self, stream: BinaryIO, first: bytes, fp: Path, path: str, mime: str | None,
        offset: int, limit: int | None) -> str:
        encoding, bom_length = next(((enc, len(bom)) for bom, enc in (
            (codecs.BOM_UTF8, "utf-8"), (codecs.BOM_UTF32_LE, "utf-32-le"), (codecs.BOM_UTF32_BE, "utf-32-be"),
            (codecs.BOM_UTF16_LE, "utf-16-le"), (codecs.BOM_UTF16_BE, "utf-16-be")) if first.startswith(bom)), ("utf-8", 0))
        selected_offset, selected_limit = max(1, offset), limit or self._DEFAULT_LIMIT
        text = _TextRange(selected_offset, selected_limit, self._MAX_CHARS)
        allow_latin = not bom_length and fp.suffix.lower() in _TEXT_EXTENSIONS
        latin: _TextRange | None = None
        decoder = codecs.getincrementaldecoder(encoding)(errors="strict")
        digest = hashlib.sha256()
        bytes_read = decoded_bytes = 0
        decode_error: str | None = None
        chunk = first
        while chunk:
            bytes_read += len(chunk)
            if bytes_read > self._MAX_FILE_SIZE_BYTES:
                return self._file_too_large(bytes_read)
            digest.update(chunk)
            payload = chunk[bom_length:] if bytes_read == len(chunk) else chunk
            if allow_latin:
                if latin is None and not payload.isascii():
                    latin = deepcopy(text)
                if latin is not None:
                    latin.feed(payload.decode("latin-1"))
            if decode_error is None:
                buffered = len(decoder.getstate()[0])
                try:
                    text.feed(decoder.decode(payload, final=False))
                except UnicodeDecodeError as e:
                    # utf-8-sig reports errors relative to the payload; UTF-16/32 count the BOM.
                    decode_error = _decode_error_message(e, (bom_length if encoding != "utf-8" else 0) + decoded_bytes - buffered)
                decoded_bytes += len(payload)
            chunk = stream.read(min(self._READ_CHUNK_SIZE, self._MAX_FILE_SIZE_BYTES + 1 - bytes_read))
        if decode_error is None:
            buffered = len(decoder.getstate()[0])
            try:
                text.feed(decoder.decode(b"", final=True))
            except UnicodeDecodeError as e:
                decode_error = _decode_error_message(e, (bom_length if encoding != "utf-8" else 0) + decoded_bytes - buffered)
        content_hash = digest.hexdigest()
        if decode_error is not None:
            if bom_length:
                return ToolResult.error(f"Error reading file: {decode_error}")
            if latin is None:
                return ToolResult.error(f"Error: Cannot read binary file {path} (MIME: {mime or 'unknown'}). "
                    "Only supported text files and images can be read.")
            text = latin
        text.finish()
        if (total := text.total) == 0:
            return f"(Empty file: {path})"
        offset = selected_offset
        if offset > total:
            return ToolResult.error(f"Error: offset {offset} is beyond end of file ({total} lines)")
        end = offset - 1 + len(text.numbered)
        result = "\n".join(text.numbered)
        if text.line_truncated:
            result += (f"\n\n(Line {offset} truncated; its remaining characters are not shown. "
                "Use exec with a targeted command to inspect the omitted content.)")
        result += (f"\n\n(Showing lines {offset}-{end} of {total}. Use offset={end + 1} to continue.)"
            if end < total else f"\n\n(End of file — {total} lines total)")
        self._file_states.record_read(fp, offset=offset, limit=limit, content_hash=content_hash, result=result)
        return result

@tool_parameters(
    tool_parameters_schema(
        path=StringSchema("The file path to write to"),
        content=StringSchema("The content to write"),
        required=["path", "content"],
    )
)
class WriteFileTool(_WritableFsTool):
    _scopes = {"core", "memory"}

    @property
    def name(self) -> str: return "write_file"

    @property
    def description(self) -> str:
        return ("Create a file or replace an entire file. "
            "Overwrites existing files and creates parent directories. " "Prefer apply_patch for partial edits.")

    async def execute(self, path: str | None = None, content: str | None = None, **kwargs: Any) -> str:
        try:
            if not path:
                raise ValueError("Unknown path")
            if content is None:
                raise ValueError("Unknown content")
            target = self._files.edit_target(path)
            target.write(content, create_parents=True)
            self._file_states.record_write(target.path)
            return f"Successfully wrote {len(content)} characters to {target.path}"
        except PermissionError as e:
            return ToolResult.error(f"Error: {e}")
        except Exception as e:
            return ToolResult.error(f"Error writing file: {e}")

@tool_parameters(
    tool_parameters_schema(
        path=StringSchema("The directory path to list"),
        recursive=BooleanSchema(description="Recursively list all files (default false)"),
        max_entries=IntegerSchema(
            description="Maximum entries to return (default 200)",
            minimum=1,
        ),
        required=["path"],
    )
)
class ListDirTool(_FsTool):
    _scopes = {"core"}
    _DEFAULT_MAX = 200
    _IGNORE_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv",
        "dist", "build", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".coverage", "htmlcov"}

    @property
    def name(self) -> str: return "list_dir"

    @property
    def description(self) -> str:
        return ("List directory contents, skipping common noise directories "
            "(.git, node_modules, __pycache__, etc.).")

    @property
    def read_only(self) -> bool: return True

    async def execute(self, path: str | None = None, recursive: bool = False,
        max_entries: int | None = None, **kwargs: Any) -> str:
        try:
            if path is None:
                raise ValueError("Unknown path")
            cap = max_entries or self._DEFAULT_MAX
            try:
                listing = self._files.list_directory(path, recursive=recursive, ignored=self._IGNORE_DIRS, limit=cap)
            except FileNotFoundError:
                return ToolResult.error(f"Error: Directory not found: {path}")
            except NotADirectoryError:
                return ToolResult.error(f"Error: Not a directory: {path}")
            total = listing.total
            items = [(f"{item}/" if is_dir else str(item)) if recursive
                else f"{'📁' if is_dir else '📄'} {item.name}" for item, is_dir in listing.entries]
            if not items and total == 0:
                return f"Directory {path} is empty"
            result = "\n".join(items)
            if total > cap:
                result += f"\n\n(truncated, showing first {cap} of {total} entries)"
            return result
        except PermissionError as e:
            return ToolResult.error(f"Error: {e}")
        except Exception as e:
            return ToolResult.error(f"Error listing directory: {e}")
