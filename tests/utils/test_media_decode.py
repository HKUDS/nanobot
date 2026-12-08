from __future__ import annotations

import base64
from pathlib import Path

import pytest

from nanobot.utils.media_decode import (
    FileSizeExceededError,
    save_base64_data_url,
)


def _data_url(payload: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64,{base64.b64encode(payload).decode()}"


def test_saves_valid_media_types_parameters_and_filenames(tmp_path: Path) -> None:
    # PNG with correct extension
    png_dir = tmp_path / "png"
    png_dir.mkdir()
    png_res = save_base64_data_url(_data_url(b"fake png"), png_dir)
    assert png_res is not None
    assert png_res.endswith(".png")
    assert Path(png_res).parent == png_dir
    assert Path(png_res).read_bytes() == b"fake png"

    # MIME parameters
    for i, mime in enumerate(("audio/webm;codecs=opus", "audio/webm;codecs=opus;name=voice.webm")):
        case_dir = tmp_path / f"mime_param_{i}"
        case_dir.mkdir()
        res = save_base64_data_url(_data_url(b"voice", mime=mime), case_dir)
        assert res is not None and res.endswith(".webm"), mime
        assert Path(res).read_bytes() == b"voice"

    # Common audio/video API-friendly extensions
    for i, (mime, suffix) in enumerate((
        ("audio/webm", ".webm"),
        ("video/webm", ".webm"),
        ("audio/ogg", ".ogg"),
        ("audio/wav", ".wav"),
        ("audio/mpga", ".mpga"),
    )):
        case_dir = tmp_path / f"audio_{i}"
        case_dir.mkdir()
        res = save_base64_data_url(_data_url(b"voice", mime=mime), case_dir)
        assert res is not None and res.endswith(suffix), f"{mime} -> {suffix}"

    # Document with safe original name
    doc_dir = tmp_path / "doc"
    doc_dir.mkdir()
    doc_res = save_base64_data_url(
        _data_url(b"%PDF-1.4", mime="application/pdf"),
        doc_dir,
        filename="quarterly report.pdf",
    )
    assert doc_res is not None and doc_res.endswith("_quarterly report.pdf")
    assert Path(doc_res).read_bytes() == b"%PDF-1.4"

    # Document with long unicode names (CJK and emoji)
    for tag, stem in (("cjk", "报告" * 40), ("emoji", "📄" * 60)):
        case_dir = tmp_path / f"unicode_{tag}"
        case_dir.mkdir()
        res = save_base64_data_url(
            _data_url(b"%PDF-1.4", mime="application/pdf"),
            case_dir,
            filename=f"{stem}.pdf",
        )
        assert res is not None, tag
        saved = Path(res)
        assert saved.parent == case_dir
        assert saved.suffix == ".pdf"
        assert len(saved.name.encode("utf-8")) <= 255
        assert "\ufffd" not in saved.name
        assert saved.read_bytes() == b"%PDF-1.4"

    # Document filename cannot escape media dir
    esc_dir = tmp_path / "escape"
    esc_dir.mkdir()
    esc_res = save_base64_data_url(
        _data_url(b"%PDF-1.4", mime="application/pdf"),
        esc_dir,
        filename="../../escape.pdf",
    )
    assert esc_res is not None
    esc_saved = Path(esc_res)
    assert esc_saved.parent == esc_dir
    assert esc_saved.suffix == ".pdf"
    assert esc_saved.read_bytes() == b"%PDF-1.4"

    # RFC 2397 case-insensitive base64 marker
    encoded = base64.b64encode(b"hello").decode()
    for i, marker in enumerate(("BASE64", "Base64")):
        case_dir = tmp_path / f"marker_{i}"
        case_dir.mkdir()
        res = save_base64_data_url(f"data:text/plain;charset=utf-8;{marker},{encoded}", case_dir)
        assert res is not None and Path(res).read_bytes() == b"hello", marker

    # Unknown MIME falls back to .bin
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    bin_res = save_base64_data_url(_data_url(b"xyz", mime="unknown/type"), bin_dir)
    assert bin_res is not None and bin_res.endswith(".bin")


def test_rejects_malformed_data_urls_and_broken_base64(tmp_path: Path) -> None:
    malformed = [
        "not-a-data-url",
        "data:;base64,eA==",
        "data:image/png,eA==",
        "data:image/png;base64=1,eA==",
        "data:image/png;base64",
    ]
    for i, data_url in enumerate(malformed):
        case_dir = tmp_path / f"malformed_{i}"
        case_dir.mkdir()
        assert save_base64_data_url(data_url, case_dir) is None, data_url
        assert list(case_dir.iterdir()) == []

    for m_idx, marker in enumerate(("base64", "BASE64")):
        for i, payload in enumerate(("not-valid-base64!!!", "@@@@")):
            case_dir = tmp_path / f"broken_{m_idx}_{i}"
            case_dir.mkdir()
            assert save_base64_data_url(f"data:image/png;{marker},{payload}", case_dir) is None
            assert list(case_dir.iterdir()) == []


def test_enforces_default_and_explicit_size_limits(tmp_path: Path) -> None:
    oversized = b"x" * (10 * 1024 * 1024 + 1)
    with pytest.raises(FileSizeExceededError, match="10MB limit"):
        save_base64_data_url(_data_url(oversized), tmp_path)

    payload = b"y" * (9 * 1024 * 1024)
    with pytest.raises(FileSizeExceededError, match="8MB limit"):
        save_base64_data_url(_data_url(payload), tmp_path, max_bytes=8 * 1024 * 1024)
