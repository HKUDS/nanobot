from __future__ import annotations

import io
import os
import shutil
import sqlite3
from collections import OrderedDict
from contextlib import closing
from pathlib import Path

import pytest
from PIL import Image

from nanobot.utils import media_metadata as dimensions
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


def test_recording_new_media_retains_cached_dimension_hits(tmp_path, monkeypatch):
    initial = []
    for index in range(5):
        path = tmp_path / f"initial_{index}.png"
        expected = (20 + index, 10 + index)
        Image.new("RGB", expected).save(path)
        record_media_dimensions(path)
        initial.append((path, expected))

    for path, expected in initial:
        assert read_media_dimensions(path) == expected

    original_connect = sqlite3.connect
    read_connects = 0
    write_connects = 0

    def counting_connect(*args, **kwargs):
        nonlocal read_connects, write_connects
        if kwargs.get("uri"):
            read_connects += 1
        else:
            write_connects += 1
        return original_connect(*args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", counting_connect)

    for step in range(3):
        added = tmp_path / f"added_{step}.png"
        added_size = (50 + step, 40 + step)
        Image.new("RGB", added_size).save(added)
        record_media_dimensions(added)
        assert read_media_dimensions(added) == added_size
        for path, expected in initial:
            assert read_media_dimensions(path) == expected

    assert read_connects == 0
    assert write_connects == 3


def test_missing_or_replaced_index_invalidates_cached_dimensions(tmp_path, create_symlink):
    first = tmp_path / "first.png"
    Image.new("RGB", (23, 17)).save(first)
    record_media_dimensions(first)
    assert read_media_dimensions(first) == (23, 17)

    # Negative misses are not cached, so recording later becomes visible immediately.
    later = tmp_path / "later.png"
    Image.new("RGB", (19, 11)).save(later)
    assert read_media_dimensions(later) is None
    record_media_dimensions(later)
    assert read_media_dimensions(later) == (19, 11)

    index = dimensions._index_path()
    backup = tmp_path / "backup.sqlite3"
    shutil.copy2(index, backup)

    # Deleting the database prevents returning stale cached hits.
    index.unlink()
    assert read_media_dimensions(first) is None

    # A newly created database only exposes records present in that database.
    record_media_dimensions(later)
    assert read_media_dimensions(later) == (19, 11)
    assert read_media_dimensions(first) is None

    # Atomically replacing the database file with a different empty DB evicts stale hits.
    empty_db = tmp_path / "empty.sqlite3"
    with closing(sqlite3.connect(empty_db)) as db, db:
        db.execute("CREATE TABLE dimensions (key BLOB UNIQUE, width INTEGER, height INTEGER)")
    empty_db.replace(index)
    assert read_media_dimensions(later) is None

    # Replacing a warm index with a symlink is rejected by S_ISREG.
    record_media_dimensions(first)
    assert read_media_dimensions(first) == (23, 17)
    index.unlink()
    create_symlink(index, backup)
    assert read_media_dimensions(first) is None


def test_dimension_cache_respects_max_entries_bound(tmp_path, monkeypatch):
    monkeypatch.setattr(dimensions, "_CACHE_MAX_ENTRIES", 4)
    monkeypatch.setattr(dimensions, "_DIMENSION_CACHE", OrderedDict())
    monkeypatch.setattr(dimensions, "_INDEX_IDENTITY", {})

    images = []
    for idx in range(6):
        path = tmp_path / f"bounded_{idx}.png"
        size = (12 + idx, 8 + idx)
        Image.new("RGB", size).save(path)
        record_media_dimensions(path)
        images.append((path, size))

    assert len(dimensions._DIMENSION_CACHE) == 4
    # Evicted entries still fall back to SQLite cleanly.
    for path, size in images:
        assert read_media_dimensions(path) == size
    assert len(dimensions._DIMENSION_CACHE) == 4
