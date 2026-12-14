from __future__ import annotations

import io
import os
from pathlib import Path

import pytest
from PIL import Image

from nanobot.utils import image_dimensions as dimensions
from nanobot.utils.image_dimensions import read_image_dimensions, record_image_dimensions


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
    record_image_dimensions(path)
    assert read_image_dimensions(path) == expected


def test_projection_can_use_resolved_path_with_a_symlinked_media_directory(tmp_path, create_symlink):
    media = tmp_path / "media"
    media.mkdir()
    alias = tmp_path / "profile-media"
    create_symlink(alias, media, target_is_directory=True)
    path = alias / "upload.png"
    Image.new("RGB", (11, 7)).save(path)
    record_image_dimensions(path)
    assert read_image_dimensions(path.resolve()) == (11, 7)


def test_replay_uses_private_record_not_image_or_sibling(tmp_path, monkeypatch, create_symlink):
    path = tmp_path / "artifact.png"
    Image.new("RGB", (40, 30)).save(path)
    record_image_dimensions(path)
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
        assert read_image_dimensions(path) == (40, 30)

    # Replace the image while deliberately preserving size and mtime.
    info = path.stat()
    replacement = tmp_path / "edit"
    replacement.write_bytes(b"x" * info.st_size)
    os.utime(replacement, ns=(info.st_atime_ns, info.st_mtime_ns))
    replacement.replace(path)
    assert read_image_dimensions(path) is None
    record_image_dimensions(path)
    assert read_image_dimensions(path) is None


def test_png_probe_skips_pixel_payload_to_find_trailing_exif(tmp_path):
    exif = Image.Exif()
    exif[274] = 8
    path = tmp_path / "noise.png"
    Image.effect_noise((1024, 384), 32).save(path, exif=exif)
    raw = path.read_bytes()
    start = raw.index(b"eXIf") - 4
    end = start + 12 + int.from_bytes(raw[start:start + 4], "big")
    # Move a real EXIF chunk after the real IDAT chunks, keeping their CRCs.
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
    record_image_dimensions(path)
    assert read_image_dimensions(path) is None
