from itertools import islice
from pathlib import Path
from zipfile import ZipFile

import pytest

from nanobot.utils.document import (
    DocumentExtractionError,
    DocxSafetyError,
    PdfSafetyError,
    extract_pdf_pages,
    open_document_line_source,
)


def _extract_lines(path: Path) -> str:
    source = open_document_line_source(path)
    assert source is not None
    try:
        return "\n".join(line.text for line in source.lines)
    finally:
        source.close()


class TestDocumentParsing:

    def test_pdf_continuation_and_content_stream_safety(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ):
        # Search lines expose page locator and continuation range
        pdf_file = tmp_path / "large.pdf"
        pdf_file.write_bytes(b"%PDF")

        class _Page:
            @staticmethod
            def get_contents():
                return None

            @staticmethod
            def extract_text():
                return "needle"

        class _Reader:
            def __init__(self, *_args, **_kwargs):
                self.pages = [_Page() for _ in range(250)]

        with monkeypatch.context() as mp:
            mp.setattr("pypdf.PdfReader", _Reader)
            source = open_document_line_source(pdf_file, pages="101-200")
            assert source is not None
            iterator = source.lines
            next(iterator)
            line = next(iterator)
            iterator.close()
            assert line.locator == "page=101,line=1"
            assert source.continuation == "pages='201-250'"

        # Rejects oversized PDF content stream in both preview and streaming line-source modes
        class _Contents:
            @staticmethod
            def get_data():
                return b"x" * 17

        class _OversizedPage:
            @staticmethod
            def get_contents():
                return _Contents()

            @staticmethod
            def extract_text():
                return "should not be reached"

        class _OversizedReader:
            def __init__(self, *_args, **_kwargs):
                self.pages = [_OversizedPage()]

        for streaming in (False, True):
            case_dir = tmp_path / f"pdf_stream_{streaming}"
            case_dir.mkdir()
            path = case_dir / "large.pdf"
            path.touch()
            with monkeypatch.context() as mp:
                mp.setattr("pypdf.PdfReader", _OversizedReader)
                mp.setattr("nanobot.utils.document._MAX_PDF_CONTENT_STREAM_SIZE", 16)
                if streaming:
                    source = open_document_line_source(path)
                    assert source is not None
                    with pytest.raises(PdfSafetyError, match="content stream exceeds"):
                        list(source.lines)
                else:
                    with pytest.raises(PdfSafetyError, match="content stream exceeds"):
                        extract_pdf_pages(path)

    def test_extract_text_xlsx_sheets_chartsheets_and_empty(self, tmp_path: Path):
        from openpyxl import Workbook
        from openpyxl.chart import BarChart, Reference

        # Multi-sheet workbook extraction
        xlsx_file = tmp_path / "test.xlsx"
        wb = Workbook()
        ws = wb.active
        ws.title = "Sheet1"
        ws["A1"] = "Name"
        ws["B1"] = "Age"
        ws["A2"] = "Alice"
        ws["B2"] = 30
        ws["A3"] = "Bob"
        ws["B3"] = 25

        ws2 = wb.create_sheet("Sheet2")
        ws2["A1"] = "Product"
        ws2["B1"] = "Price"
        ws2["A2"] = "Widget"
        ws2["B2"] = 9.99
        wb.save(xlsx_file)
        wb.close()

        result = _extract_lines(xlsx_file)
        assert "--- Sheet: Sheet1 ---" in result
        assert "--- Sheet: Sheet2 ---" in result
        assert "Alice" in result
        assert "Bob" in result
        assert "Widget" in result
        assert "9.99" in result

        # Chartsheet inserted at any index is skipped cleanly
        for chart_index in (0, 1, 2):
            case_dir = tmp_path / f"chart_{chart_index}"
            case_dir.mkdir()
            report_file = case_dir / "report.xlsx"
            workbook = Workbook()
            first_sheet = workbook.active
            first_sheet.title = "Sales"
            first_sheet.append(["Revenue", 42])
            second_sheet = workbook.create_sheet("Notes")
            second_sheet.append(["Forecast", 50])
            chart = BarChart()
            chart.add_data(Reference(first_sheet, min_col=2, min_row=1))
            workbook.create_chartsheet("Dashboard", index=chart_index).add_chart(chart)
            workbook.save(report_file)
            workbook.close()

            assert _extract_lines(report_file) == (
                "--- Sheet: Sales ---\nRevenue\t42\n\n--- Sheet: Notes ---\nForecast\t50"
            ), chart_index
            source = open_document_line_source(report_file)
            assert source is not None, chart_index
            assert [
                (line.text, line.extracted_line, line.locator)
                for line in source.lines
                if line.searchable
            ] == [
                ("Revenue\t42", 2, "sheet='Sales',row=1"),
                ("Forecast\t50", 5, "sheet='Notes',row=1"),
            ], chart_index

        # Empty sheet
        empty_file = tmp_path / "empty.xlsx"
        empty_wb = Workbook()
        empty_wb.remove(empty_wb.active)
        empty_wb.create_sheet("EmptySheet")
        empty_wb.save(empty_file)
        empty_wb.close()

        empty_result = _extract_lines(empty_file)
        assert empty_result == "--- Sheet: EmptySheet ---" or empty_result == ""

    def test_extract_text_office_archive_and_xlsx_streaming_limits(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        from openpyxl import Workbook, load_workbook

        # Rejects oversized uncompressed office archive
        office_file = tmp_path / "oversized.docx"
        with ZipFile(office_file, "w") as archive:
            archive.writestr("word/document.xml", "x" * 32)
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.utils.document._MAX_OFFICE_UNCOMPRESSED_SIZE", 16)
            with pytest.raises(DocumentExtractionError, match="Office document expands beyond"):
                open_document_line_source(office_file)

        # Stops streaming XLSX rows once caller stops reading
        xlsx_file = tmp_path / "large.xlsx"
        wb = Workbook(write_only=True)
        ws = wb.create_sheet()
        for index in range(100):
            ws.append([f"row-{index}-" + "x" * 20])
        wb.save(xlsx_file)

        visited = 0
        real_load_workbook = load_workbook

        def tracked_load_workbook(*args, **kwargs):
            workbook = real_load_workbook(*args, **kwargs)
            worksheet = workbook[workbook.sheetnames[0]]
            original_iter_rows = worksheet.iter_rows

            def tracked_rows(*row_args, **row_kwargs):
                nonlocal visited
                for row in original_iter_rows(*row_args, **row_kwargs):
                    visited += 1
                    yield row

            worksheet.iter_rows = tracked_rows
            return workbook

        with monkeypatch.context() as mp:
            mp.setattr("openpyxl.load_workbook", tracked_load_workbook)
            source = open_document_line_source(xlsx_file)
            assert source is not None
            try:
                head = list(islice(source.lines, 3))
            finally:
                source.close()

        assert len(head) == 3
        assert visited < 100

    def test_extract_text_docx_paragraphs_tables_and_empty(self, tmp_path: Path):
        from docx import Document

        # Headings and paragraphs
        docx_file = tmp_path / "test.docx"
        doc = Document()
        doc.add_heading("Test Document", 0)
        doc.add_paragraph("This is paragraph one.")
        doc.add_paragraph("This is paragraph two.")
        doc.save(docx_file)

        result = _extract_lines(docx_file)
        assert "Test Document" in result
        assert "This is paragraph one." in result
        assert "This is paragraph two." in result

        # Preserves paragraph and table order
        form_file = tmp_path / "form.docx"
        doc = Document()
        doc.add_paragraph("Applicant details")
        table = doc.add_table(rows=2, cols=2)
        table.cell(0, 0).text = "Name"
        table.cell(0, 1).text = "Ada Lovelace"
        table.cell(1, 0).text = "Project"
        table.cell(1, 1).text = "Analytical Engine"
        doc.add_paragraph("End of form")
        doc.save(form_file)

        form_result = _extract_lines(form_file)
        assert "Name\tAda Lovelace" in form_result
        assert "Project\tAnalytical Engine" in form_result
        assert form_result.index("Applicant details") < form_result.index("Name\tAda Lovelace")
        assert form_result.index("Analytical Engine") < form_result.index("End of form")

        # Preserves nested table text order
        nested_file = tmp_path / "nested-form.docx"
        doc = Document()
        outer_cell = doc.add_table(rows=1, cols=1).cell(0, 0)
        outer_cell.add_paragraph("Contact")
        nested = outer_cell.add_table(rows=1, cols=2)
        nested.cell(0, 0).text = "Email"
        nested.cell(0, 1).text = "ada@example.com"
        outer_cell.add_paragraph("Preferred contact")
        doc.save(nested_file)

        nested_result = _extract_lines(nested_file)
        assert "Contact" in nested_result
        assert "Email" in nested_result
        assert "ada@example.com" in nested_result
        assert "Preferred contact" in nested_result
        assert (
            nested_result.index("Contact")
            < nested_result.index("Email")
            < nested_result.index("ada@example.com")
            < nested_result.index("Preferred contact")
        )

        # Empty DOCX returns empty string
        empty_file = tmp_path / "empty.docx"
        Document().save(empty_file)
        assert _extract_lines(empty_file) == ""

    def test_extract_text_docx_merges_and_safety_bounds(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ):
        from docx import Document
        from docx.table import _Row

        from nanobot.utils import document as document_utils

        # Does not expand horizontal grid spans via _Row.cells
        merged_file = tmp_path / "merged.docx"
        doc = Document()
        table = doc.add_table(rows=1, cols=2)
        table.cell(0, 0).merge(table.cell(0, 1)).text = "Only once"
        doc.save(merged_file)

        def fail_on_expansion(_row: _Row):
            pytest.fail("row.cells expands gridSpan before extraction can apply a bound")

        with monkeypatch.context() as mp:
            mp.setattr(_Row, "cells", property(fail_on_expansion))
            assert _extract_lines(merged_file) == "Only once"

        # Keeps vertical merges compact
        vertical_file = tmp_path / "vertical-merge.docx"
        doc = Document()
        table = doc.add_table(rows=2, cols=2)
        table.cell(0, 0).merge(table.cell(1, 0)).text = "Group"
        table.cell(0, 1).text = "First"
        table.cell(1, 1).text = "Second"
        doc.save(vertical_file)
        assert _extract_lines(vertical_file) == "Group\tFirst\n\tSecond"

        # Bounds physical table cell count
        cells_file = tmp_path / "too-many-cells.docx"
        doc = Document()
        doc.add_table(rows=1, cols=2)
        doc.save(cells_file)
        with monkeypatch.context() as mp:
            mp.setattr(document_utils, "_MAX_DOCX_TABLE_CELLS", 1)
            with pytest.raises(DocxSafetyError, match="table cells"):
                _extract_lines(cells_file)

        # Bounds table nesting depth
        depth_file = tmp_path / "nested-too-deep.docx"
        doc = Document()
        outer_cell = doc.add_table(rows=1, cols=1).cell(0, 0)
        outer_cell.add_table(rows=1, cols=1).cell(0, 0).text = "Nested"
        doc.save(depth_file)
        with monkeypatch.context() as mp:
            mp.setattr(document_utils, "_MAX_DOCX_TABLE_DEPTH", 1)
            with pytest.raises(DocxSafetyError, match="table nesting"):
                _extract_lines(depth_file)

    def test_extract_text_pptx_slides_tables_and_grouped_shapes(self, tmp_path: Path):
        from pptx import Presentation
        from pptx.util import Inches

        # Slides with title and textbox
        pptx_file = tmp_path / "test.pptx"
        prs = Presentation()
        slide1 = prs.slides.add_slide(prs.slide_layouts[0])
        for shape in slide1.shapes:
            if hasattr(shape, "text"):
                shape.text = "First Slide Title"
        slide2 = prs.slides.add_slide(prs.slide_layouts[5])
        left = top = width = height = 1000000
        textbox = slide2.shapes.add_textbox(left, top, width, height)
        textbox.text_frame.text = "Bullet point content"
        prs.save(pptx_file)

        result = _extract_lines(pptx_file)
        assert "--- Slide 1 ---" in result
        assert "--- Slide 2 ---" in result
        assert len(result) > 0

        # Basic PPTX table
        table_file = tmp_path / "table.pptx"
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        table = slide.shapes.add_table(2, 2, Inches(1), Inches(1), Inches(4), Inches(1)).table
        table.cell(0, 0).text = "Header A"
        table.cell(0, 1).text = "Header B"
        table.cell(1, 0).text = "Alice"
        table.cell(1, 1).text = "Bob"
        prs.save(table_file)

        table_result = _extract_lines(table_file)
        assert "Header A" in table_result
        assert "Header B" in table_result
        assert "Alice" in table_result
        assert "Bob" in table_result

        # PPTX table preserves empty columns and omits whitespace-only rows
        empty_col_cases = [
            (("Alice", "", "100"), "Alice\t\t100"),
            (("", "10", "100"), "\t10\t100"),
            (("Alice", "10", ""), "Alice\t10\t"),
            (("", " ", ""), None),
        ]
        for idx, (cells, expected) in enumerate(empty_col_cases):
            case_dir = tmp_path / f"pptx_cols_{idx}"
            case_dir.mkdir()
            col_file = case_dir / "empty-columns.pptx"
            prs = Presentation()
            slide = prs.slides.add_slide(prs.slide_layouts[6])
            table = slide.shapes.add_table(2, 3, Inches(1), Inches(1), Inches(4), Inches(1)).table
            for column, text in enumerate(("Name", "Q1", "Q2")):
                table.cell(0, column).text = text
            for column, text in enumerate(cells):
                table.cell(1, column).text = text
            prs.save(col_file)

            col_result = _extract_lines(col_file)
            expected_lines = ["--- Slide 1 ---", "Name\tQ1\tQ2"]
            if expected is not None:
                expected_lines.append(expected)
            assert col_result == "\n".join(expected_lines), cells

        # Grouped shapes
        grouped_file = tmp_path / "grouped.pptx"
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        group = slide.shapes.add_group_shape()
        inner = group.shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(1))
        inner.text_frame.text = "Inside group"
        prs.save(grouped_file)

        grouped_result = _extract_lines(grouped_file)
        assert "Inside group" in grouped_result
