import mimetypes
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any
from zipfile import BadZipFile, ZipFile

from nanobot.utils.helpers import detect_image_mime

if TYPE_CHECKING:
    from pypdf import PdfReader

_MAX_TEXT_LENGTH = 200_000
_MAX_EXTRACT_FILE_SIZE = 50 * 1024 * 1024
_MAX_OFFICE_ARCHIVE_MEMBERS = 10_000
_MAX_OFFICE_UNCOMPRESSED_SIZE = 256 * 1024 * 1024
_MAX_OFFICE_MEMBER_SIZE = 128 * 1024 * 1024
_MAX_DOCX_TABLE_CELLS = 100_000
_MAX_DOCX_TABLE_DEPTH = 8
_MAX_PDF_CONTENT_STREAM_SIZE = 32 * 1024 * 1024
_MAX_PDF_ATTACHMENT_PAGES = 100

class _TextCollector:
    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.parts: list[str] = []
        self.length = 0
        self.truncated = False

    def add(self, text: str, *, separator: str = "") -> bool:
        if not text:
            return True
        prefix = separator if self.parts else ""
        chunk = prefix + text
        remaining = self.limit - self.length
        if len(chunk) > remaining:
            if remaining > 0:
                self.parts.append(chunk[:remaining])
                self.length += remaining
            self.truncated = True
            return False
        self.parts.append(chunk)
        self.length += len(chunk)
        return True

    def render(self) -> str:
        text = "".join(self.parts)
        if self.truncated:
            text += f"... (truncated at {self.limit} chars)"
        return text

class PdfSafetyError(Exception):
    pass

class PdfPageRangeError(Exception):
    pass

class DocxSafetyError(Exception):
    pass

class DocumentExtractionError(Exception):
    pass

@dataclass(frozen=True, slots=True)
class PdfExtraction:
    text: str
    total_pages: int
    start_page: int
    end_page: int
    truncated: bool = False

@dataclass(frozen=True, slots=True)
class LocatedDocumentLine:
    text: str
    extracted_line: int
    locator: str
    searchable: bool = True
    column_starts: tuple[int, ...] | None = None

@dataclass(frozen=True, slots=True)
class DocumentLineSource:
    lines: Iterator[LocatedDocumentLine]
    continuation: str | None = None

    def close(self) -> None:
        if (close := getattr(self.lines, 'close', None)) is not None:
            close()

def open_document_line_source(path: str | Path, *, pages: str | None = None, suffix: str | None = None,
    ) -> DocumentLineSource | None:
    path = Path(path)
    ext = (path.suffix if suffix is None else suffix).lower()
    if ext not in {".pdf", ".docx", ".xlsx", ".pptx"}:
        return None
    if not path.exists():
        raise DocumentExtractionError(f"file not found: {path}")
    try:
        if path.stat().st_size > _MAX_EXTRACT_FILE_SIZE:
            raise DocumentExtractionError(f"file exceeds {_MAX_EXTRACT_FILE_SIZE // (1024 * 1024)} MB limit")
    except OSError as e:
        raise DocumentExtractionError(f"failed to inspect file: {e!s}") from e
    if ext == ".pdf":
        try:
            from pypdf import PdfReader
            reader = PdfReader(path, strict=False)
            if (total_pages := len(reader.pages)) == 0:
                return DocumentLineSource(iter(()))
            start, requested_end = _parse_pdf_page_range(pages, total_pages)
        except PdfPageRangeError:
            raise
        except Exception as e:
            raise DocumentExtractionError(f"failed to open PDF: {e!s}") from e
        end = min(requested_end, start + _MAX_PDF_ATTACHMENT_PAGES - 1)
        continuation = (f"pages='{end + 2}-{min(end + 1 + _MAX_PDF_ATTACHMENT_PAGES, total_pages)}'"
            if end < total_pages - 1 else None)
        def iter_pdf() -> Iterator[LocatedDocumentLine]:
            extracted_line, wrote_page = 0, False
            for index, text in _iter_pdf_page_text(reader, start, end):
                if wrote_page:
                    yield LocatedDocumentLine("", (extracted_line := extracted_line + 1), "", searchable=False)
                yield LocatedDocumentLine(f"--- Page {index + 1} ---", (extracted_line := extracted_line + 1), "", searchable=False)
                page_line = 0
                for text_line in text.splitlines():
                    extracted_line += 1
                    if not text_line:
                        yield LocatedDocumentLine("", extracted_line, "", searchable=False)
                    else:
                        yield LocatedDocumentLine(text_line, extracted_line, f"page={index + 1},line={(page_line := page_line + 1)}")
                wrote_page = True
        return DocumentLineSource(iter_pdf(), continuation=continuation)
    _check_office_archive(path)
    if ext == ".xlsx":
        try:
            from openpyxl import load_workbook
        except ImportError as e:
            raise DocumentExtractionError("openpyxl not installed") from e
        def iter_xlsx() -> Iterator[LocatedDocumentLine]:
            with path.open("rb") as source:
                try:
                    workbook = load_workbook(source, read_only=True, data_only=True)
                except Exception as e:
                    raise DocumentExtractionError(f"failed to open XLSX: {e!s}") from e
                extracted_line, wrote_document_content = 0, False
                try:
                    for worksheet in workbook.worksheets:
                        sheet_name, wrote_header = worksheet.title, False
                        worksheet.reset_dimensions()
                        for row_index, row in enumerate(worksheet.iter_rows(values_only=True), 1):
                            cells = [str(cell) if cell is not None else "" for cell in row]
                            if not (row_text := "\t".join(cells)).strip():
                                continue
                            column_starts: list[int] = []
                            offset = 0
                            for cell in cells:
                                column_starts.append(offset)
                                offset += len(cell) + 1
                            if not wrote_header:
                                if wrote_document_content:
                                    yield LocatedDocumentLine("", (extracted_line := extracted_line + 1), "", searchable=False)
                                yield LocatedDocumentLine(f"--- Sheet: {sheet_name} ---", (extracted_line := extracted_line + 1), "", searchable=False)
                                wrote_header = wrote_document_content = True
                            yield LocatedDocumentLine(row_text, (extracted_line := extracted_line + 1),
                                f"sheet={sheet_name!r},row={row_index}", column_starts=tuple(column_starts))
                finally:
                    workbook.close()
        return DocumentLineSource(iter_xlsx())
    if ext == ".pptx":
        try:
            from pptx import Presentation as PptxPresentation
        except ImportError as e:
            raise DocumentExtractionError("python-pptx not installed") from e
        try:
            presentation = PptxPresentation(str(path))
        except Exception as e:
            raise DocumentExtractionError(f"failed to open PPTX: {e!s}") from e
        def iter_pptx() -> Iterator[LocatedDocumentLine]:
            extracted_line, wrote_slide = 0, False
            for slide_number, slide in enumerate(presentation.slides, 1):
                slide_text: list[str] = []
                for shape in slide.shapes:
                    _collect_pptx_shape_text(shape, slide_text)
                if not (rendered_lines := [line for text in slide_text for line in text.splitlines()]):
                    continue
                if wrote_slide:
                    yield LocatedDocumentLine("", (extracted_line := extracted_line + 1), "", searchable=False)
                yield LocatedDocumentLine(f"--- Slide {slide_number} ---", (extracted_line := extracted_line + 1), "", searchable=False)
                slide_line = 0
                for text_line in rendered_lines:
                    extracted_line += 1
                    if not text_line:
                        yield LocatedDocumentLine("", extracted_line, "", searchable=False)
                    else:
                        yield LocatedDocumentLine(text_line, extracted_line, f"slide={slide_number},line={(slide_line := slide_line + 1)}")
                wrote_slide = True
        return DocumentLineSource(iter_pptx())
    try:
        from docx import Document as DocxDocument
        from docx.table import Table, _Cell  # pyright: ignore[reportPrivateUsage]
        from docx.text.paragraph import Paragraph
    except ImportError as e:
        raise DocumentExtractionError("python-docx not installed") from e
    try:
        document = DocxDocument(str(path))
    except Exception as e:
        raise DocumentExtractionError(f"failed to open DOCX: {e!s}") from e
    def iter_docx() -> Iterator[LocatedDocumentLine]:
        table_cell_count = 0
        def cell_text(cell: _Cell, depth: int) -> str:
            parts: list[str] = []
            for block in cell.iter_inner_content():
                if isinstance(block, Paragraph):
                    if text := " ".join(block.text.split()):
                        parts.append(text)
                elif isinstance(block, Table):  # pyright: ignore[reportUnnecessaryIsInstance]
                    parts.extend(row.replace("\t", " | ") for row in table_rows(block, depth + 1))
            return " ".join(parts)
        def table_rows(table: Table, depth: int) -> Iterator[str]:
            nonlocal table_cell_count
            if depth > _MAX_DOCX_TABLE_DEPTH:
                raise DocxSafetyError(f"table nesting exceeds {_MAX_DOCX_TABLE_DEPTH} levels")
            for row in table.rows:
                cells: list[str] = []
                for tc in row._tr.tc_lst:  # pyright: ignore[reportPrivateUsage]
                    if (table_cell_count := table_cell_count + 1) > _MAX_DOCX_TABLE_CELLS:
                        raise DocxSafetyError(f"document contains more than {_MAX_DOCX_TABLE_CELLS} table cells")
                    cells.append(cell_text(_Cell(tc, table), depth))
                if any(cells):
                    yield "\t".join(cells)
        def blocks() -> Iterator[tuple[str, bool]]:
            for block in document.iter_inner_content():
                if isinstance(block, Paragraph):
                    if text := block.text.strip():
                        yield text, True
                elif isinstance(block, Table):  # pyright: ignore[reportUnnecessaryIsInstance]
                    for idx, row_text in enumerate(table_rows(block, 1)):
                        yield row_text, idx == 0
        extracted_line, paragraph, wrote_content = 0, 0, False
        for text, separate in blocks():
            if wrote_content and separate:
                yield LocatedDocumentLine("", (extracted_line := extracted_line + 1), "", searchable=False)
            for text_line in text.splitlines():
                extracted_line += 1
                if not text_line:
                    yield LocatedDocumentLine("", extracted_line, "", searchable=False)
                else:
                    yield LocatedDocumentLine(text_line, extracted_line, f"paragraph={(paragraph := paragraph + 1)}")
            wrote_content = True
    return DocumentLineSource(iter_docx())

def _check_office_archive(path: Path) -> None:
    try:
        with ZipFile(path) as archive:
            members = archive.infolist()
    except (BadZipFile, OSError) as e:
        raise DocumentExtractionError(f"invalid Office document: {e!s}") from e
    if len(members) > _MAX_OFFICE_ARCHIVE_MEMBERS:
        raise DocumentExtractionError(f"Office document contains too many files ({len(members)})")
    total_size = 0
    for member in members:
        if member.flag_bits & 0x1:
            raise DocumentExtractionError("encrypted Office documents are not supported")
        if member.file_size > _MAX_OFFICE_MEMBER_SIZE:
            raise DocumentExtractionError("Office document contains an oversized internal file")
        total_size += member.file_size
        if total_size > _MAX_OFFICE_UNCOMPRESSED_SIZE:
            raise DocumentExtractionError(f"Office document expands beyond the {_MAX_OFFICE_UNCOMPRESSED_SIZE / (1024 * 1024):g} MB safety limit")

def _iter_pdf_page_text(reader: "PdfReader", start: int, end: int) -> Iterator[tuple[int, str]]:
    for index in range(start, end + 1):
        page = reader.pages[index]
        contents = page.get_contents()
        if contents is not None and len(contents.get_data()) > _MAX_PDF_CONTENT_STREAM_SIZE:
            raise PdfSafetyError(f"page {index + 1} content stream exceeds "
                f"{_MAX_PDF_CONTENT_STREAM_SIZE // (1024 * 1024)} MB limit")
        if text := (page.extract_text() or "").strip():
            yield index, text

def extract_pdf_pages(path: Path, *, pages: str | None = None, max_pages: int = _MAX_PDF_ATTACHMENT_PAGES,
    max_chars: int = _MAX_TEXT_LENGTH) -> PdfExtraction:
    from pypdf import PdfReader
    reader = PdfReader(path, strict=False)
    if (total_pages := len(reader.pages)) == 0:
        return PdfExtraction("", 0, 0, -1)
    start, end = _parse_pdf_page_range(pages, total_pages)
    end = min(end, start + max_pages - 1)
    collector = _TextCollector(max_chars)
    for index, text in _iter_pdf_page_text(reader, start, end):
        page_text = f"--- Page {index + 1} ---\n{text}"
        if collector.parts and collector.length + 2 + len(page_text) > max_chars:
            end = index - 1
            break
        if not collector.add(page_text, separator="\n\n"):
            end = index
            break
    return PdfExtraction(collector.render(), total_pages, start, end, truncated=collector.truncated)

def _parse_pdf_page_range(pages: str | None, total_pages: int) -> tuple[int, int]:
    if not pages:
        return 0, total_pages - 1
    page_word = "page" if total_pages == 1 else "pages"
    guidance = (f"document has {total_pages} {page_word}; " f"use a page number or range within 1-{total_pages}")
    values = pages.strip().split("-")
    if len(values) not in {1, 2}:
        raise PdfPageRangeError(guidance)
    try:
        start = int(values[0])
        end = int(values[-1])
    except ValueError as e:
        raise PdfPageRangeError(guidance) from e
    if start < 1 or end < start or start > total_pages:
        raise PdfPageRangeError(guidance)
    return start - 1, min(end, total_pages) - 1
def _collect_pptx_shape_text(shape: Any, out: list[str]) -> None:
    if (sub_shapes := getattr(shape, "shapes", None)) is not None:
        for sub in sub_shapes:
            _collect_pptx_shape_text(sub, out)
        return
    if getattr(shape, "has_table", False):
        for row in shape.table.rows:
            if any(cells := [cell.text.strip() for cell in row.cells]):
                out.append("\t".join(cells))
        return
    if text := getattr(shape, "text", ""):
        out.append(text)

def is_image_file(path: str) -> bool:
    p, mime = Path(path), None
    if p.is_file():
        try:
            with p.open("rb") as f:
                mime = detect_image_mime(f.read(16))
        except OSError:
            mime = None
    mime = mime or mimetypes.guess_type(path)[0]
    return bool(mime and mime.startswith("image/") and mime != "image/svg+xml")

def reference_non_image_attachments(content: str, media: list[str]) -> tuple[str, list[str]]:
    image_paths: list[str] = []
    attachment_refs: list[str] = []
    counts = {"File": 0, "Video": 0}
    has_references = "[File #" in content or "[Video #" in content
    for path in media:
        try:
            if (candidate := Path(path).expanduser()).is_file():
                path = str(candidate.resolve(strict=False))
        except (OSError, RuntimeError, TypeError, ValueError):
            pass
        if is_image_file(path):
            image_paths.append(path)
        else:
            reference = f"[Attachment: {path}]"
            if has_references:
                kind = "Video" if (mimetypes.guess_type(path)[0] or "").startswith("video/") else "File"
                counts[kind] += 1
                short = f"[{kind} #{counts[kind]}]"
                label = short if short in content else f"[{kind} #{counts[kind]}: {Path(path).name}]"
                if label in content:
                    reference += f" = {label}"
            attachment_refs.append(reference)
    if attachment_refs:
        suffix = "\n".join(attachment_refs)
        content = f"{content}\n\n{suffix}" if content else suffix
    return content, image_paths
