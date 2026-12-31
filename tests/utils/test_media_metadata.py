from __future__ import annotations

import base64
import io
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import pytest
from PIL import Image

from nanobot.config.loader import set_config_path
from nanobot.utils import media_metadata as dimensions
from nanobot.utils.artifacts import (
    ArtifactError,
    decode_image_data_url,
    store_generated_image_artifact,
)
from nanobot.utils.media_decode import (
    FileSizeExceededError,
    save_base64_data_url,
)
from nanobot.utils.media_metadata import read_media_dimensions, record_media_dimensions
from nanobot.utils.video_dimensions import video_dimensions


@pytest.mark.parametrize(("extension", "options", "expected"), [
    ("gif", {}, (31, 13)),
    ("webp", {"lossless": True}, (31, 13)),
    ("webp", {"lossless": False}, (31, 13)),
    ("webp", {"exif": True}, (13, 31)),
    ("png", {"exif": True}, (13, 31)),
])
def test_records_intrinsic_dimensions(tmp_path, extension, options, expected):
    path = tmp_path / f"snap.{extension}"
    exif = Image.Exif()
    exif[274] = 7
    Image.new("RGB", (31, 13)).save(path, **(options | {"exif": exif} if "exif" in options else options))
    record_media_dimensions(path)
    assert read_media_dimensions(path) == expected


def test_projection_can_use_resolved_path_with_a_symlinked_media_directory(tmp_path, create_symlink):
    media = tmp_path / "media"
    media.mkdir()
    alias = tmp_path / "profile-media"
    create_symlink(alias, media, target_is_directory=True)
    path = alias / "upload.png"
    Image.new("RGB", (11, 7)).save(path)
    record_media_dimensions(path)
    assert read_media_dimensions(path.resolve()) == (11, 7)


def test_replay_uses_private_record_not_image_or_sibling(tmp_path, monkeypatch, create_symlink):
    path = tmp_path / "artifact.png"
    Image.new("RGB", (40, 30)).save(path)
    record_media_dimensions(path)
    assert list(tmp_path.iterdir()) == [path]
    secret = tmp_path / "private"
    secret.write_text('{"prompt": "private", "width": 1, "height": 2}')
    create_symlink(path.with_suffix(".json"), secret)

    def no_open(*args, **kwargs):
        pytest.fail("replay must not open the media or an adjacent sidecar")

    with monkeypatch.context() as mp:
        mp.setattr(os, "open", no_open)
        mp.setattr(Path, "open", no_open)
        mp.setattr("builtins.open", no_open)
        assert read_media_dimensions(path) == (40, 30)

    info = path.stat()
    replacement = tmp_path / "edit"
    replacement.write_bytes(b"x" * info.st_size)
    os.utime(replacement, ns=(info.st_atime_ns, info.st_mtime_ns))
    replacement.replace(path)
    assert read_media_dimensions(path) is None
    record_media_dimensions(path)
    assert read_media_dimensions(path) is None


def test_png_probe_skips_pixel_payload_to_find_trailing_exif(tmp_path):
    exif = Image.Exif()
    exif[274] = 8
    path = tmp_path / "noise.png"
    Image.effect_noise((1024, 384), 32).save(path, exif=exif)
    raw = path.read_bytes()
    start = raw.index(b"eXIf") - 4
    end = start + 12 + int.from_bytes(raw[start:start + 4], "big")
    raw = raw[:start] + raw[end:-12] + raw[start:end] + raw[-12:]

    class MeteredStream(io.BytesIO):
        bytes_read = 0

        def read(self, size=-1):
            assert size >= 0, "unbounded image read"
            self.bytes_read += size
            return super().read(size)

    stream = MeteredStream(raw)
    assert dimensions._measure(stream, len(raw)) == (384, 1024)
    assert stream.bytes_read < 1024 < len(raw)


def test_dimensions_exceeding_layout_budget_are_omitted(tmp_path):
    path = tmp_path / "huge.png"
    Image.new("RGB", (1, 1)).save(path)
    raw = bytearray(path.read_bytes())
    raw[16:24] = b"\xff" * 8
    path.write_bytes(raw)
    record_media_dimensions(path)
    assert read_media_dimensions(path) is None


@pytest.mark.parametrize("raw", [
    b"\0\0\0\x04moov",  # smaller than its own header
    b"\0\0\0\x01moov" + b"\xff" * 8,  # extended size outside file
    bytes.fromhex("1a45dfa3 80 18538067 ff 1654ae6b 00"),  # invalid EBML size
    bytes.fromhex("1a45dfa3 80 18538067 ff 1654ae6b 8c ae 8a e0 88 b0 82 ffff ba 82 ffff"),
])
def test_malformed_or_oversized_video_has_no_layout_hint(tmp_path, raw):
    path = tmp_path / "video.webm"
    path.write_bytes(raw)
    record_media_dimensions(path)
    assert read_media_dimensions(path) is None


def test_video_probe_has_one_header_budget_for_all_tracks():
    empty_tracks = b"\0\0\0\x08trak" * 1000
    raw = b"\0\0\0\0moov" + empty_tracks
    stream = io.BytesIO(raw)
    assert video_dimensions(stream, len(raw)) is None
    assert stream.tell() <= 256 * 8


PNG_DATA_URL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


def test_decode_image_data_url_validates_image_payload() -> None:
    raw, mime = decode_image_data_url(PNG_DATA_URL)

    assert raw.startswith(b"\x89PNG")
    assert mime == "image/png"

    with pytest.raises(ArtifactError):
        decode_image_data_url("data:image/png;base64,not-base64")


def test_store_generated_image_artifact_writes_image_and_sidecar(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.loader._current_config_path", None)
    set_config_path(tmp_path / "config.json")
    created_at = datetime(2026, 5, 8, 12, 0, tzinfo=timezone.utc)

    artifact = store_generated_image_artifact(
        PNG_DATA_URL,
        prompt="draw a tiny pixel",
        model="openai/gpt-5.4-image-2",
        source_images=["/tmp/ref.png"],
        save_dir="generated",
        created_at=created_at,
    )

    image_path = Path(artifact["path"])
    assert image_path.is_file()
    assert read_media_dimensions(image_path) == (1, 1)
    assert image_path.parent == tmp_path / "media" / "generated" / "2026-05-08"
    assert artifact["id"].startswith("img_")
    assert artifact["mime"] == "image/png"

    sidecar = image_path.with_suffix(".json")
    metadata = json.loads(sidecar.read_text(encoding="utf-8"))
    assert metadata["path"] == str(image_path)
    assert metadata["source_images"] == ["/tmp/ref.png"]


def test_store_generated_image_artifact_rejects_unsafe_save_dir(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.config.loader._current_config_path", None)
    set_config_path(tmp_path / "config.json")

    with pytest.raises(ArtifactError):
        store_generated_image_artifact(
            PNG_DATA_URL,
            prompt="x",
            model="m",
            save_dir="../outside",
        )


def _data_url(payload: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64,{base64.b64encode(payload).decode()}"


def test_saves_valid_media_types_parameters_and_filenames(tmp_path: Path) -> None:
    png_dir = tmp_path / "png"
    png_dir.mkdir()
    png_res = save_base64_data_url(_data_url(b"fake png"), png_dir)
    assert png_res is not None
    assert png_res.endswith(".png")
    assert Path(png_res).parent == png_dir
    assert Path(png_res).read_bytes() == b"fake png"

    for i, mime in enumerate(("audio/webm;codecs=opus", "audio/webm;codecs=opus;name=voice.webm")):
        case_dir = tmp_path / f"mime_param_{i}"
        case_dir.mkdir()
        res = save_base64_data_url(_data_url(b"voice", mime=mime), case_dir)
        assert res is not None and res.endswith(".webm"), mime
        assert Path(res).read_bytes() == b"voice"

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

    doc_dir = tmp_path / "doc"
    doc_dir.mkdir()
    doc_res = save_base64_data_url(
        _data_url(b"%PDF-1.4", mime="application/pdf"),
        doc_dir,
        filename="quarterly report.pdf",
    )
    assert doc_res is not None and doc_res.endswith("_quarterly report.pdf")
    assert Path(doc_res).read_bytes() == b"%PDF-1.4"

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

    encoded = base64.b64encode(b"hello").decode()
    for i, marker in enumerate(("BASE64", "Base64")):
        case_dir = tmp_path / f"marker_{i}"
        case_dir.mkdir()
        res = save_base64_data_url(f"data:text/plain;charset=utf-8;{marker},{encoded}", case_dir)
        assert res is not None and Path(res).read_bytes() == b"hello", marker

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
