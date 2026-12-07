import base64
import codecs
import hashlib
import os
import re
import sys
import tracemalloc
from unittest.mock import patch

import pytest

from nanobot.agent.tools import file_state
from nanobot.agent.tools.filesystem import ReadFileTool, WriteFileTool
from nanobot.utils.document import (
    DocumentExtractionError,
    DocumentLineSource,
    LocatedDocumentLine,
)


class _ReadStreamWrapper:
    def __init__(self, stream):
        self.stream = stream

    def __getattr__(self, name):
        return getattr(self.stream, name)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return self.stream.__exit__(*args)


def _document_source(text: str) -> DocumentLineSource:
    lines = (
        LocatedDocumentLine(line, line_no, "")
        for line_no, line in enumerate(text.splitlines(), 1)
    )
    return DocumentLineSource(lines)


class TestReadDedup:

    @pytest.mark.asyncio
    async def test_dedup_stub_invalidation_and_mtime_hash_fallback(self, tmp_path, monkeypatch):
        # 1. Second read returns unchanged stub
        case_dir = tmp_path / "unchanged_stub"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        f = case_dir / "data.txt"
        f.write_text("\n".join(f"line {i}" for i in range(100)), encoding="utf-8")
        with file_state.file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(f))
        assert "line 0" in first
        with file_state.file_read_context("read-2", lambda: {"read-1": first}):
            second = await tool.execute(path=str(f))
        assert "unchanged" in second.lower()
        assert "line 0" not in second

        # 2. Visible unchanged receipt skips text parsing
        case_dir = tmp_path / "skip_parse"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        f = case_dir / "data.txt"
        f.write_text("one\ntwo\n", encoding="utf-8")
        with file_state.file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(f), limit=1)

        def fail_parse(*_args):
            raise AssertionError("unchanged content must not be parsed again")

        with monkeypatch.context() as mp:
            mp.setattr(tool, "_read_text", fail_parse)
            with file_state.file_read_context("read-2", lambda: {"read-1": first}):
                second = await tool.execute(path=str(f), limit=1)
        assert second == f"[File unchanged since last read: {f}]"

        # 3. External modification invalidates dedup
        case_dir = tmp_path / "external_mod"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        f = case_dir / "data.txt"
        f.write_text("original", encoding="utf-8")
        with file_state.file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(f))
        f.write_text("modified content", encoding="utf-8")
        with file_state.file_read_context("read-2", lambda: {"read-1": first}):
            second = await tool.execute(path=str(f))
        assert "modified content" in second

        # 4. Content hash fallback detects edits even when mtime is unchanged
        case_dir = tmp_path / "same_mtime"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        f = case_dir / "data.txt"
        f.write_text("original", encoding="utf-8")
        with file_state.file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(f))
        original_mtime = os.path.getmtime(f)
        f.write_text("modified", encoding="utf-8")
        os.utime(f, (original_mtime, original_mtime))
        assert os.path.getmtime(f) == original_mtime
        with file_state.file_read_context("read-2", lambda: {"read-1": first}):
            second = await tool.execute(path=str(f))
        assert "modified" in second
        assert "unchanged" not in second.lower()

        # 5. Different offset returns full range
        case_dir = tmp_path / "diff_offset"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        f = case_dir / "data.txt"
        f.write_text("\n".join(f"line {i}" for i in range(1, 21)), encoding="utf-8")
        with file_state.file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(f), offset=1, limit=5)
        with file_state.file_read_context("read-2", lambda: {"read-1": first}):
            second = await tool.execute(path=str(f), offset=6, limit=5)
        assert "line 6" in second

        # 6. First read after WriteFileTool returns full content
        case_dir = tmp_path / "after_write"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        write_tool = WriteFileTool(workspace=case_dir)
        f = case_dir / "fresh.txt"
        result = await write_tool.execute(path=str(f), content="hello")
        assert "Successfully" in result
        read_result = await tool.execute(path=str(f))
        assert "hello" in read_result
        assert "unchanged" not in read_result.lower()

        # 7. Repeated image reads always return full content
        case_dir = tmp_path / "repeated_image"
        case_dir.mkdir()
        tool = ReadFileTool(workspace=case_dir)
        f = case_dir / "img.png"
        f.write_bytes(b"\x89PNG\r\n\x1a\nfake-png-data")
        first = await tool.execute(path=str(f))
        second = await tool.execute(path=str(f))
        assert second == first
        assert second[0]["type"] == "image_url"
        encoded = base64.b64encode(f.read_bytes()).decode("ascii")
        assert second[0]["image_url"]["url"] == f"data:image/png;base64,{encoded}"
        assert second[0]["_meta"]["path"] == str(f)
        assert second[1] == {"type": "text", "text": f"(Image file: {f})"}

    @pytest.mark.asyncio
    async def test_read_without_a_usable_receipt_makes_one_pass(self, tmp_path, monkeypatch):
        raw = b"first\n" + b"x" * 80 + b"\nlast\n"
        real_fdopen = os.fdopen

        for case in ("fresh", "force", "not_visible", "different_range"):
            case_dir = tmp_path / case
            case_dir.mkdir()
            tool = ReadFileTool(workspace=case_dir)
            f = case_dir / "data.txt"
            f.write_bytes(raw)
            if case != "fresh":
                with file_state.file_read_context("read-1", lambda: {}):
                    first = await tool.execute(path=str(f), limit=1)
            else:
                first = ""
            counts = {"bytes": 0, "seeks": 0}

            class CountingStream(_ReadStreamWrapper):
                def read(self, size):
                    chunk = self.stream.read(size)
                    counts["bytes"] += len(chunk)
                    return chunk

                def seek(self, *args):
                    counts["seeks"] += 1
                    return self.stream.seek(*args)

            with monkeypatch.context() as mp:
                mp.setattr(
                    "nanobot.execution.files.os.fdopen",
                    lambda *args, **kwargs: CountingStream(real_fdopen(*args, **kwargs)),
                )
                visible = {} if case == "not_visible" else {"read-1": first}
                offset = 2 if case == "different_range" else 1
                with file_state.file_read_context("read-2", lambda: visible):
                    result = await tool.execute(
                        path=str(f), offset=offset, limit=1, force=case == "force",
                    )

            assert result.startswith(f"{offset}| "), f"case={case}"
            assert counts == {"bytes": len(raw), "seeks": 0}, f"case={case}"
            assert tool._file_states.get(f).content_hash == hashlib.sha256(raw).hexdigest(), (
                f"case={case}"
            )

    @pytest.mark.asyncio
    async def test_text_encoding_boms_and_line_endings(self, tmp_path):
        tool = ReadFileTool(workspace=tmp_path)

        # Known text extension falls back to latin-1
        csv_file = tmp_path / "legacy.csv"
        csv_file.write_bytes("name\ncafé".encode("latin-1"))
        result = await tool.execute(path=str(csv_file))
        assert "1| name" in result
        assert "2| café" in result

        # BOM-marked unicode text uses declared encoding; BOM-only is empty
        for encoding in ("utf-8-sig", "utf-16", "utf-32"):
            case_dir = tmp_path / encoding.replace("-", "_")
            case_dir.mkdir()
            case_tool = ReadFileTool(workspace=case_dir)

            unicode_file = case_dir / "unicode.txt"
            unicode_file.write_bytes("Hello 世界\nSecond line".encode(encoding))
            result = await case_tool.execute(path=str(unicode_file))
            assert "1| Hello 世界" in result, f"encoding={encoding}"
            assert "2| Second line" in result, f"encoding={encoding}"
            assert "\x00" not in result, f"encoding={encoding}"

            empty_file = case_dir / "empty.txt"
            empty_file.write_bytes("".encode(encoding))
            result = await case_tool.execute(path=str(empty_file))
            assert result == f"(Empty file: {empty_file})", f"encoding={encoding}"

        # CRLF is normalized to LF and LF-only is preserved
        for name, raw in (
            ("crlf.txt", b"alpha\r\nbeta\r\ngamma\r\n"),
            ("lf.txt", b"alpha\nbeta\ngamma\n"),
        ):
            f = tmp_path / name
            f.write_bytes(raw)
            result = await tool.execute(path=str(f))
            assert "\r" not in result, f"file={name}"
            assert "alpha" in result and "beta" in result and "gamma" in result, f"file={name}"


# Cross-session isolation (issue #3571)
# Each session must keep its own read cache. When session A reads a file,
# session B reading the same file must still receive the full content, not
# the "[File unchanged since last read]" dedup stub. Within each session,
# the original result must also remain in the current model context.

class TestReadDedupSessionIsolation:

    @pytest.mark.asyncio
    async def test_session_isolation_across_instances_and_bound_file_states(self, tmp_path):
        # 1. Separate tool instances do not share dedup state
        f = tmp_path / "shared.txt"
        f.write_text("\n".join(f"line {i}" for i in range(10)), encoding="utf-8")

        session_a_tool = ReadFileTool(workspace=tmp_path)
        session_b_tool = ReadFileTool(workspace=tmp_path)

        first = await session_a_tool.execute(path=str(f))
        assert "line 0" in first

        second = await session_b_tool.execute(path=str(f))
        assert "unchanged" not in second.lower(), (
            "Session B should not inherit session A's read-dedup state. "
            f"Got: {second!r}"
        )
        assert "line 0" in second

        # 2. Shared AgentLoop tool uses task-local FileStates binding
        shared_tool = ReadFileTool(workspace=tmp_path)
        session_a = file_state.FileStates()
        session_b = file_state.FileStates()

        token = file_state.bind_file_states(session_a)
        try:
            with file_state.file_read_context("read-a1", lambda: {}):
                first = await shared_tool.execute(path=str(f))
            with file_state.file_read_context("read-a2", lambda: {"read-a1": first}):
                repeat = await shared_tool.execute(path=str(f))
        finally:
            file_state.reset_file_states(token)

        assert "line 0" in first
        assert "unchanged" in repeat.lower()

        token = file_state.bind_file_states(session_b)
        try:
            second_session_read = await shared_tool.execute(path=str(f))
        finally:
            file_state.reset_file_states(token)

        assert "unchanged" not in second_session_read.lower()
        assert "line 0" in second_session_read


class TestReadPdf:

    @pytest.fixture()
    def tool(self, tmp_path, monkeypatch):
        monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
        return ReadFileTool(workspace=tmp_path)

    @pytest.mark.asyncio
    async def test_pdf_text_extraction_page_ranges_and_errors(self, tool, tmp_path):
        # Missing PDF reports file not found
        missing = await tool.execute(path=str(tmp_path / "nope.pdf"))
        assert "Error" in missing
        assert "not found" in missing

        fitz = pytest.importorskip("fitz")

        # Single-page PDF returns text content
        single_path = tmp_path / "test.pdf"
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((72, 72), "Hello PDF World")
        doc.save(str(single_path))
        doc.close()

        result = await tool.execute(path=str(single_path))
        assert "Hello PDF World" in result

        # Invalid and out-of-bounds page ranges are rejected
        bad_range = await tool.execute(path=str(single_path), pages="bad")
        assert "Invalid page range" in bad_range

        out_of_bounds = await tool.execute(path=str(single_path), pages="99")
        assert out_of_bounds == (
            "Error: Invalid page range '99': document has 1 page; "
            "use a page number or range within 1-1."
        )

        # Multi-page PDF honours pages parameter
        multi_path = tmp_path / "multi.pdf"
        doc = fitz.open()
        for i in range(5):
            page = doc.new_page()
            page.insert_text((72, 72), f"Page {i + 1} content")
        doc.save(str(multi_path))
        doc.close()

        selected = await tool.execute(path=str(multi_path), pages="2-3")
        assert "Page 2 content" in selected
        assert "Page 3 content" in selected
        assert "Page 1 content" not in selected

    @pytest.mark.asyncio
    async def test_pdf_character_limit_continuation_and_oversized_page(
        self, tmp_path, monkeypatch,
    ):
        fitz = pytest.importorskip("pymupdf")

        # Character limit preserves all pages across continuation for 2 and 3 pages
        for page_count in (2, 3):
            case_dir = tmp_path / f"pages_{page_count}"
            case_dir.mkdir()
            pdf_path = case_dir / "report.pdf"
            doc = fitz.open()
            markers = []
            for number in range(1, page_count + 1):
                marker = f"END_OF_PAGE_{number}"
                markers.append(marker)
                page = doc.new_page()
                page.insert_text((72, 72), "Report details " * 4 + "\n" + marker)
            doc.save(pdf_path)
            doc.close()

            with monkeypatch.context() as mp:
                mp.setattr("nanobot.config.loader._current_config_path", case_dir / "config.json")
                case_tool = ReadFileTool(workspace=case_dir)
                mp.setattr(case_tool, "_MAX_CHARS", 130)

                outputs = []
                pages = None
                for _ in range(page_count):
                    result = await case_tool.execute(path=str(pdf_path), pages=pages)
                    outputs.append(result)
                    continuation = re.search(r"Use pages='([^']+)'", result)
                    if continuation is None:
                        break
                    pages = continuation[1]

            combined = "\n".join(outputs)
            for marker in markers:
                assert combined.count(marker) == 1, f"page_count={page_count}, marker={marker}"
            assert "truncated" not in combined, f"page_count={page_count}"
            assert "Use pages=" not in outputs[-1], f"page_count={page_count}"

        # Oversized single page reports unreturned text and continues on next page
        dense_dir = tmp_path / "dense"
        dense_dir.mkdir()
        pdf_path = dense_dir / "dense.pdf"
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((72, 72), "\n".join(["Dense page content " * 3] * 8))
        page = doc.new_page()
        page.insert_text((72, 72), "Second page complete")
        doc.save(pdf_path)
        doc.close()

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", dense_dir / "config.json")
            case_tool = ReadFileTool(workspace=dense_dir)
            mp.setattr(case_tool, "_MAX_CHARS", 130)

            result = await case_tool.execute(path=str(pdf_path))
            assert "Page 1 was truncated" in result
            assert "remaining text on this page is not shown" in result
            assert "Use pages='2-2'" in result
            second = await case_tool.execute(path=str(pdf_path), pages="2")
            assert "Second page complete" in second
            assert "truncated" not in second


@pytest.mark.skipif(sys.platform == "win32", reason="/dev directory doesn't exist on Windows")
class TestReadDeviceBlacklist:

    @pytest.mark.asyncio
    async def test_device_paths_and_symlinks_are_blocked(self, tmp_path):
        tool = ReadFileTool()
        for dev_path in ("/dev/random", "/dev/urandom", "/dev/zero", "/proc/self/fd/0"):
            result = await tool.execute(path=dev_path)
            assert "Error" in result, f"path={dev_path}"
            if dev_path == "/dev/random":
                assert "blocked" in result.lower() or "device" in result.lower()

        ws_tool = ReadFileTool(workspace=tmp_path)
        link = tmp_path / "zero-link"
        link.symlink_to("/dev/zero")
        result = await ws_tool.execute(path=str(link))
        assert "Error" in result
        assert "blocked" in result.lower() or "device" in result.lower()


class TestReadOfficeDocuments:

    @pytest.fixture()
    def tool(self, tmp_path):
        return ReadFileTool(workspace=tmp_path)

    @pytest.mark.asyncio
    async def test_office_document_extraction_and_line_ranges(self, tool, tmp_path):
        # DOCX extraction
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source("Title\n\nParagraph 1"),
        ):
            f = tmp_path / "test.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "Title" in result
        assert "Paragraph 1" in result
        assert "Error" not in result

        # XLSX extraction
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source("--- Sheet: Sheet1 ---\nName\tAge\nAlice\t30"),
        ):
            f = tmp_path / "test.xlsx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "Sheet1" in result
        assert "Alice" in result

        # Extracted line ranges (offset/limit)
        extracted = "--- Sheet: Sheet1 ---\nName\tAge\nAlice\t30\nBob\t25"
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source(extracted),
        ):
            f = tmp_path / "range.xlsx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f), offset=3, limit=1)
        assert "3| Alice\t30" in result
        assert "Name\tAge" not in result
        assert "Use offset=4 to continue" in result

        # PPTX extraction
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source(
                "--- Slide 1 ---\nWelcome\n--- Slide 2 ---\nContent"
            ),
        ):
            f = tmp_path / "test.pptx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "Welcome" in result
        assert "Content" in result

    @pytest.mark.asyncio
    async def test_office_range_reaches_beyond_attachment_preview_limit(
        self,
        tool,
        tmp_path,
        monkeypatch,
    ):
        from openpyxl import Workbook

        from nanobot.utils import document as document_utils

        workbook_path = tmp_path / "long.xlsx"
        workbook = Workbook()
        sheet = workbook.active
        for row in range(1, 20):
            sheet.append([f"ordinary-row-{row}"])
        sheet.append(["late-content"])
        workbook.save(workbook_path)
        workbook.close()
        monkeypatch.setattr(document_utils, "_MAX_TEXT_LENGTH", 50)

        preview = document_utils.extract_text(workbook_path)
        assert preview is not None
        assert "late-content" not in preview

        result = await tool.execute(path=str(workbook_path), offset=21, limit=1)

        assert "21| late-content" in result
        assert "beyond end" not in result

    @pytest.mark.asyncio
    async def test_office_document_errors_and_empty_extraction(self, tool, tmp_path):
        # Missing library error
        with patch(
            "nanobot.utils.document.open_document_line_source",
            side_effect=DocumentExtractionError("python-docx not installed"),
        ):
            f = tmp_path / "missing_lib.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "Error" in result
        assert "python-docx not installed" in result

        # Corrupt file error
        with patch(
            "nanobot.utils.document.open_document_line_source",
            side_effect=DocumentExtractionError("failed to extract DOCX: bad zip"),
        ):
            f = tmp_path / "corrupt.docx"
            f.write_bytes(b"not-a-zip")
            result = await tool.execute(path=str(f))
        assert "Error" in result
        assert "failed to extract DOCX" in result

        # Unsupported extension (extractor returns None)
        with patch("nanobot.utils.document.open_document_line_source", return_value=None):
            f = tmp_path / "unsupported.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "Error" in result
        assert "Unsupported" in result

        # Empty document returns descriptive message
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source(""),
        ):
            f = tmp_path / "empty.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "no extractable text" in result


class TestOfficeDocTruncation:

    @pytest.fixture()
    def tool(self, tmp_path):
        return ReadFileTool(workspace=tmp_path)

    @pytest.mark.asyncio
    async def test_office_document_truncation_behavior(self, tool, tmp_path):
        # Large document is truncated
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source("x" * 200_000),
        ):
            f = tmp_path / "large.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert len(result) <= ReadFileTool._MAX_CHARS + 100
        assert "truncated at ~128K chars" in result

        # Small document is not truncated
        with patch(
            "nanobot.utils.document.open_document_line_source",
            return_value=_document_source("Hello world"),
        ):
            f = tmp_path / "small.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "truncated" not in result
        assert "Hello world" in result

        # Error response is not truncated
        with patch(
            "nanobot.utils.document.open_document_line_source",
            side_effect=DocumentExtractionError(
                "failed to extract DOCX: something went wrong"
            ),
        ):
            f = tmp_path / "bad.docx"
            f.write_bytes(b"PK")
            result = await tool.execute(path=str(f))
        assert "Error" in result
        assert "truncated" not in result


class TestBoundedTextReads:

    @pytest.mark.asyncio
    async def test_chunked_text_matches_splitlines_and_normalization(self, tmp_path, monkeypatch):
        content = (
            "a" * 15 + "\r\n" + "prefix\r\r\nnext\rsolo\n"
            + "\v\f\x1c\x1d\x1e\x85\u2028\u2029界😀end"
        )
        lines = content.replace("\r\n", "\n").splitlines()
        encodings = [
            ("utf-8", b""),
            ("utf-8", codecs.BOM_UTF8),
            ("utf-16-le", codecs.BOM_UTF16_LE),
            ("utf-16-be", codecs.BOM_UTF16_BE),
            ("utf-32-le", codecs.BOM_UTF32_LE),
            ("utf-32-be", codecs.BOM_UTF32_BE),
        ]

        for chunk_size in (16, 17):
            for idx, (encoding, bom) in enumerate(encodings):
                case_dir = tmp_path / f"chunk_{chunk_size}_{idx}"
                case_dir.mkdir()
                f = case_dir / "mixed.txt"
                f.write_bytes(bom + content.encode(encoding))
                tool = ReadFileTool(workspace=case_dir)
                with monkeypatch.context() as mp:
                    mp.setattr(tool, "_READ_CHUNK_SIZE", chunk_size)
                    for offset, limit in [(1, 3), (4, 4), (len(lines), 1)]:
                        end = min(offset - 1 + limit, len(lines))
                        expected = "\n".join(
                            f"{number}| {line}"
                            for number, line in enumerate(lines[offset - 1:end], offset)
                        )
                        if end < len(lines):
                            expected += (
                                f"\n\n(Showing lines {offset}-{end} of {len(lines)}. "
                                f"Use offset={end + 1} to continue.)"
                            )
                        else:
                            expected += f"\n\n(End of file — {len(lines)} lines total)"
                        assert (
                            await tool.execute(path=str(f), offset=offset, limit=limit, force=True)
                            == expected
                        ), f"chunk_size={chunk_size}, encoding={encoding}, bom={bool(bom)}"
                    result = await tool.execute(path=str(f), offset=len(lines) + 1, force=True)
                    assert result == (
                        f"Error: offset {len(lines) + 1} is beyond end of file ({len(lines)} lines)"
                    )

    @pytest.mark.asyncio
    async def test_chunked_decoding_fallbacks_and_malformed_boms(self, tmp_path, monkeypatch):
        # 1. Late UTF-8 error falls back to latin-1 for known text files, errors on binary files
        case_dir = tmp_path / "late_utf8"
        case_dir.mkdir()
        raw = b"caf\xc3\xa9\n" + b"x" * 50 + b"\x85last\xff"
        tool = ReadFileTool(workspace=case_dir)
        with monkeypatch.context() as mp:
            mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
            text_file = case_dir / "legacy.txt"
            text_file.write_bytes(raw)
            result = await tool.execute(path=str(text_file), limit=1)
            assert result == "1| cafÃ©\n\n(Showing lines 1-1 of 3. Use offset=2 to continue.)"
            assert tool._file_states.get(text_file).content_hash == hashlib.sha256(raw).hexdigest()

            binary = case_dir / "data.bin"
            binary.write_bytes(raw)
            result = await tool.execute(path=str(binary), limit=1)
            assert result.is_error
            assert str(result).startswith(f"Error: Cannot read binary file {binary} (MIME:")
            assert tool._file_states.get(binary) is None

        # 2. Latin-1 fallback preserves prior ASCII and split line boundary
        case_dir = tmp_path / "latin1_boundary"
        case_dir.mkdir()
        f = case_dir / "legacy.txt"
        raw = b"first\n" + b"a" * 9 + b"\r" + b"\xc3\xa9\xff\nlast\n"
        f.write_bytes(raw)
        tool = ReadFileTool(workspace=case_dir)
        with monkeypatch.context() as mp:
            mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
            result = await tool.execute(path=str(f), limit=4)
        assert result == "1| first\n2| aaaaaaaaa\n3| Ã©ÿ\n4| last\n\n(End of file — 4 lines total)"
        assert tool._file_states.get(f).content_hash == hashlib.sha256(raw).hexdigest()

        # 3. Malformed BOM-marked files keep original UnicodeDecodeError
        malformed_cases = [
            (codecs.BOM_UTF8 + b"a" * 40 + b"\xc3", "utf-8-sig"),
            (codecs.BOM_UTF8 + b"a" * 40 + b"\xfflater", "utf-8-sig"),
            (codecs.BOM_UTF16_LE + b"a\x00" * 20 + b"\x00", "utf-16"),
            (codecs.BOM_UTF32_BE + b"\x00\x00\x00a" * 10 + b"\x00\x11\x00\x00", "utf-32"),
        ]
        for idx, (bad_raw, encoding) in enumerate(malformed_cases):
            case_dir = tmp_path / f"malformed_bom_{idx}"
            case_dir.mkdir()
            f = case_dir / "broken.txt"
            f.write_bytes(bad_raw)
            tool = ReadFileTool(workspace=case_dir)
            with pytest.raises(UnicodeDecodeError) as exc:
                bad_raw.decode(encoding)
            with monkeypatch.context() as mp:
                mp.setattr(tool, "_READ_CHUNK_SIZE", 17)
                result = await tool.execute(path=str(f), limit=1)
            assert result.is_error, f"case={idx}, encoding={encoding}"
            assert result == f"Error reading file: {exc.value}", f"case={idx}, encoding={encoding}"

    @pytest.mark.asyncio
    async def test_image_reads_magic_extension_and_growth_limit(self, tmp_path, monkeypatch):
        # Magic bytes and extension-based image reads
        image_cases = [
            ("image.dat", b"\x89PNG\r\n\x1a\ncontents", "image/png"),
            ("image.png", b"plain text with image extension", "image/png"),
        ]
        for idx, (filename, raw, mime) in enumerate(image_cases):
            case_dir = tmp_path / f"img_{idx}"
            case_dir.mkdir()
            f = case_dir / filename
            f.write_bytes(raw)
            tool = ReadFileTool(workspace=case_dir)
            result = await tool.execute(path=str(f), limit=1)
            assert result[0]["image_url"]["url"] == (
                f"data:{mime};base64,{base64.b64encode(raw).decode()}"
            )
            assert result[1] == {"type": "text", "text": f"(Image file: {f})"}

        # Growing image file during read respects size limit
        case_dir = tmp_path / "growing_img"
        case_dir.mkdir()
        f = case_dir / "growing.png"
        f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"x" * 16)
        tool = ReadFileTool(workspace=case_dir)
        real_fdopen = os.fdopen

        class GrowingStream(_ReadStreamWrapper):
            def __init__(self, stream):
                super().__init__(stream)
                self.grown = False

            def read(self, size):
                chunk = self.stream.read(size)
                if not self.grown:
                    self.grown = True
                    with f.open("ab") as out:
                        out.write(b"y" * 64)
                return chunk

        with monkeypatch.context() as mp:
            mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
            mp.setattr(tool, "_MAX_FILE_SIZE_BYTES", 64)
            mp.setattr(
                "nanobot.execution.files.os.fdopen",
                lambda *args, **kwargs: GrowingStream(real_fdopen(*args, **kwargs)),
            )
            result = await tool.execute(path=str(f))

        assert result.is_error
        assert "File too large to read" in result

    @pytest.mark.asyncio
    async def test_hash_precheck_detects_out_of_range_and_concurrent_changes(
        self, tmp_path, monkeypatch,
    ):
        # 1. Hash and dedup cover changes outside selected line range even with same mtime
        case_dir = tmp_path / "outside_range"
        case_dir.mkdir()
        f = case_dir / "data.txt"
        raw = b"first\n" + b"x" * 100 + b"\nend-A\n"
        f.write_bytes(raw)
        tool = ReadFileTool(workspace=case_dir)
        with monkeypatch.context() as mp:
            mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
            with file_state.file_read_context("read-1", lambda: {}):
                first = await tool.execute(path=str(f), limit=1)
            assert tool._file_states.get(f).content_hash == hashlib.sha256(raw).hexdigest()
            with file_state.file_read_context("read-2", lambda: {"read-1": first}):
                assert "File unchanged" in await tool.execute(path=str(f), limit=1)

            mtime = f.stat().st_mtime_ns
            changed = raw.replace(b"end-A", b"end-B")
            f.write_bytes(changed)
            os.utime(f, ns=(mtime, mtime))
            with file_state.file_read_context("read-3", lambda: {"read-1": first}):
                reread = await tool.execute(path=str(f), limit=1)
            assert reread == first
            assert tool._file_states.get(f).content_hash == hashlib.sha256(changed).hexdigest()

        # 2. Changed file is redetected and hashed after precheck (utf16 and image)
        real_fdopen = os.fdopen
        for new_type in ("utf16", "image"):
            case_dir = tmp_path / f"redetect_{new_type}"
            case_dir.mkdir()
            f = case_dir / "data.txt"
            f.write_bytes(b"original\n")
            tool = ReadFileTool(workspace=case_dir)
            with file_state.file_read_context("read-1", lambda: {}):
                first = await tool.execute(path=str(f))
            f.write_bytes(b"intermediate bytes\n")
            final = (
                "new text\n".encode("utf-16")
                if new_type == "utf16"
                else b"\x89PNG\r\n\x1a\nimage data"
            )

            class ChangeAfterPrecheck(_ReadStreamWrapper):
                def __init__(self, stream):
                    super().__init__(stream)
                    self.changed = False

                def read(self, size):
                    chunk = self.stream.read(size)
                    if not chunk and not self.changed:
                        self.changed = True
                        f.write_bytes(final)
                    return chunk

            with monkeypatch.context() as mp:
                mp.setattr(
                    "nanobot.execution.files.os.fdopen",
                    lambda *args, **kwargs: ChangeAfterPrecheck(real_fdopen(*args, **kwargs)),
                )
                with file_state.file_read_context("read-2", lambda: {"read-1": first}):
                    second = await tool.execute(path=str(f))

            if new_type == "image":
                assert second[0]["image_url"]["url"] == (
                    f"data:image/png;base64,{base64.b64encode(final).decode()}"
                )
                assert tool._file_states.get(f).content_hash == (
                    hashlib.sha256(b"original\n").hexdigest()
                )
            else:
                assert second == "1| new text\n\n(End of file — 1 lines total)"
                assert tool._file_states.get(f).content_hash == hashlib.sha256(final).hexdigest()
                with file_state.file_read_context("read-3", lambda: {"read-2": second}):
                    repeat = await tool.execute(path=str(f))
                assert repeat == f"[File unchanged since last read: {f}]"

    @pytest.mark.asyncio
    async def test_size_limits_growth_and_nonregular_file_rejection(self, tmp_path, monkeypatch):
        real_fdopen = os.fdopen

        # 1. Growth during hash precheck respects size limit and preserves prior hash
        case_dir = tmp_path / "growth_precheck"
        case_dir.mkdir()
        f = case_dir / "data.txt"
        raw = b"first\n" + b"x" * 20
        f.write_bytes(raw)
        tool = ReadFileTool(workspace=case_dir)
        with monkeypatch.context() as mp:
            mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
            mp.setattr(tool, "_MAX_FILE_SIZE_BYTES", 64)
            with file_state.file_read_context("read-1", lambda: {}):
                first = await tool.execute(path=str(f))

            class GrowingStream(_ReadStreamWrapper):
                def __init__(self, stream):
                    super().__init__(stream)
                    self.grown = False

                def read(self, size):
                    chunk = self.stream.read(size)
                    if not self.grown:
                        self.grown = True
                        with f.open("ab") as out:
                            out.write(b"y" * 64)
                    return chunk

            mp.setattr(
                "nanobot.execution.files.os.fdopen",
                lambda *args, **kwargs: GrowingStream(real_fdopen(*args, **kwargs)),
            )
            with file_state.file_read_context("read-2", lambda: {"read-1": first}):
                result = await tool.execute(path=str(f))

        assert result.is_error
        assert "File too large to read" in result
        assert tool._file_states.get(f).content_hash == hashlib.sha256(raw).hexdigest()

        # 2. File exactly at size limit is readable
        case_dir = tmp_path / "exact_limit"
        case_dir.mkdir()
        f = case_dir / "exact.txt"
        raw = b"x" * 99 + b"\n"
        f.write_bytes(raw)
        tool = ReadFileTool(workspace=case_dir)
        with monkeypatch.context() as mp:
            mp.setattr(tool, "_MAX_FILE_SIZE_BYTES", len(raw))
            mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
            result = await tool.execute(path=str(f), limit=1)
        assert result == "1| " + "x" * 99 + "\n\n(End of file — 1 lines total)"
        assert tool._file_states.get(f).content_hash == hashlib.sha256(raw).hexdigest()

        # 3. Opened non-regular file (TOCTOU pipe replacement) is rejected
        case_dir = tmp_path / "nonregular"
        case_dir.mkdir()
        f = case_dir / "replaced.txt"
        f.write_text("regular", encoding="utf-8")
        target = f.resolve()
        read_fd, write_fd = os.pipe()
        os.close(write_fd)
        real_open = os.open

        def open_replacement(path, flags, *args, **kwargs):
            if os.fspath(path) == os.fspath(target):
                return read_fd
            return real_open(path, flags, *args, **kwargs)

        tool = ReadFileTool()
        try:
            with monkeypatch.context() as scoped:
                scoped.setattr("nanobot.execution.files.os.open", open_replacement)
                result = await tool.execute(path=str(f))
        finally:
            try:
                os.close(read_fd)
            except OSError:
                pass
        assert result.is_error
        assert result == f"Error: Not a file: {f}"

        # 4. Growth after open is read once and respects size limit
        for exceeds_limit in (False, True):
            case_dir = tmp_path / f"growth_after_open_{exceeds_limit}"
            case_dir.mkdir()
            f = case_dir / "growing.txt"
            original = b"first\n" + b"x" * 40 + b"\nlast\n"
            addition = b"extra\n" * (12 if exceeds_limit else 1)
            f.write_bytes(original)
            tool = ReadFileTool(workspace=case_dir)
            read_text = tool._read_text

            def append_before_reading_rest(
                stream, first, *args, _f=f, _addition=addition, _read_text=read_text,
            ):
                with _f.open("ab") as out:
                    out.write(_addition)
                return _read_text(stream, first, *args)

            with monkeypatch.context() as mp:
                mp.setattr(tool, "_READ_CHUNK_SIZE", 16)
                mp.setattr(tool, "_MAX_FILE_SIZE_BYTES", 100)
                mp.setattr(tool, "_read_text", append_before_reading_rest)
                result = await tool.execute(path=str(f), limit=1)

            if exceeds_limit:
                assert result.is_error
                assert "File too large to read" in result
                assert tool._file_states.get(f) is None
            else:
                assert result == "1| first\n\n(Showing lines 1-1 of 4. Use offset=2 to continue.)"
                assert tool._file_states.get(f).content_hash == (
                    hashlib.sha256(original + addition).hexdigest()
                )

    @pytest.mark.asyncio
    async def test_bounded_python_allocations_for_images_and_long_lines(self, tmp_path, monkeypatch):
        if tracemalloc.is_tracing():
            pytest.skip("requires isolated tracemalloc accounting")

        # 1. Small image does not allocate the file size limit
        case_dir = tmp_path / "small_img"
        case_dir.mkdir()
        f = case_dir / "small.png"
        f.write_bytes(b"\x89PNG\r\n\x1a\ncontents")
        tool = ReadFileTool(workspace=case_dir)
        await tool.execute(path=str(f))

        tracemalloc.start()
        try:
            result = await tool.execute(path=str(f))
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        assert result[0]["type"] == "image_url"
        assert peak < 2 * 1024 * 1024

        # 2. Shrunk image after receipt check does not allocate old file size
        case_dir = tmp_path / "shrunk_img"
        case_dir.mkdir()
        f = case_dir / "data.txt"
        f.write_bytes(b"x" * (8 * 1024 * 1024))
        tool = ReadFileTool(workspace=case_dir)
        with file_state.file_read_context("read-1", lambda: {}):
            first = await tool.execute(path=str(f), limit=1)
        with f.open("r+b") as out:
            out.seek(-1, os.SEEK_END)
            out.write(b"y")
        image = b"\x89PNG\r\n\x1a\nsmall"
        real_fdopen = os.fdopen

        class ChangeAfterPrecheck(_ReadStreamWrapper):
            def __init__(self, stream):
                super().__init__(stream)
                self.changed = False

            def read(self, size):
                chunk = self.stream.read(size)
                if not chunk and not self.changed:
                    self.changed = True
                    f.write_bytes(image)
                return chunk

        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.execution.files.os.fdopen",
                lambda *args, **kwargs: ChangeAfterPrecheck(real_fdopen(*args, **kwargs)),
            )
            tracemalloc.start()
            try:
                with file_state.file_read_context("read-2", lambda: {"read-1": first}):
                    result = await tool.execute(path=str(f), limit=1)
                peak = tracemalloc.get_traced_memory()[1]
            finally:
                tracemalloc.stop()
        assert result[0]["image_url"]["url"] == (
            f"data:image/png;base64,{base64.b64encode(image).decode()}"
        )
        assert peak < 3 * 1024 * 1024

        # 3. Large unbroken line has bounded Python allocations at offsets 1 and 2
        case_dir = tmp_path / "long_line"
        case_dir.mkdir()
        large_file = case_dir / "large.txt"
        with large_file.open("wb") as out:
            out.write(b"first\n")
            for _ in range(128):
                out.write(b"x" * 65536)
            out.write(b"\nlast\n")
        warmup = case_dir / "warmup.txt"
        warmup.write_text("warmup", encoding="utf-8")

        for offset in (1, 2):
            tool = ReadFileTool(workspace=case_dir)
            await tool.execute(path=str(warmup))
            tracemalloc.start()
            try:
                result = await tool.execute(path=str(large_file), offset=offset, limit=1)
                peak = tracemalloc.get_traced_memory()[1]
            finally:
                tracemalloc.stop()
            assert "of 3. Use offset=" in result, f"offset={offset}"
            if offset == 2:
                assert "Line 2 truncated" in result
            assert peak < 3 * 1024 * 1024, f"offset={offset}"
