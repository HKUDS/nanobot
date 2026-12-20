"""Optional display hints for owned images. Only the save path inspects image bytes."""

from __future__ import annotations

import hashlib
import io
import os
import sqlite3
import stat
from contextlib import closing
from functools import lru_cache
from pathlib import Path
from typing import BinaryIO

from nanobot.config.paths import get_config_path

_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
_MAX_PREFIX = 256 * 1024
_MAX_CHUNKS = 256
_MAX_PIXELS = 32_000_000
_MAX_SIDE = 65_535
_MAX_RECORDS = 16_384


def _index_path() -> Path:
    # Outside both the served media tree and the workspace. Never consult an
    # adjacent sidecar: generated *.json files can contain prompts and paths.
    return get_config_path().absolute().parent / "image-dimensions.sqlite3"


def _file_key(path: Path, info: os.stat_result) -> bytes:
    # A profile or media directory can have symlinked ancestors. Use the file
    # identity on filesystems that provide one, not the path spelling at save.
    identity = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    digest = hashlib.sha256(repr(identity).encode("ascii"))
    if not info.st_ino:
        digest.update(os.fsencode(os.path.normcase(path.resolve(strict=True))))
    return digest.digest()


def _valid_size(width: int, height: int) -> bool:
    return 0 < width <= _MAX_SIDE and 0 < height <= _MAX_SIDE and width * height <= _MAX_PIXELS


@lru_cache(maxsize=2048)
def _lookup(index: Path, revision: int, key: bytes) -> tuple[int, int] | None:
    # Cache misses too: old images have no records. A write changes the index
    # revision, including writes made by another process using this profile.
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True, timeout=0)) as db:
        row = db.execute("SELECT width, height FROM dimensions WHERE key = ?", (key,)).fetchone()
    if row and type(row[0]) is int and type(row[1]) is int and _valid_size(row[0], row[1]):
        return row[0], row[1]
    return None


def read_image_dimensions(path: Path) -> tuple[int, int] | None:
    """Look up a saved version's oriented size without opening the media file."""
    if path.suffix.lower() not in _SUFFIXES:
        return None
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode):
            index = _index_path()
            db_info = index.lstat()
            if stat.S_ISREG(db_info.st_mode):
                return _lookup(index, db_info.st_mtime_ns, _file_key(path, info))
    except (OSError, ValueError, sqlite3.Error):
        pass
    return None


def _png_size(stream: BinaryIO, end: int, header: bytes) -> tuple[int, int] | None:
    width, height = int.from_bytes(header[16:20], "big"), int.from_bytes(header[20:24], "big")
    if not _valid_size(width, height):
        return None
    if width == height:
        return width, height
    # Pillow's PNG getexif() can inflate every pixel to find trailing EXIF.
    # Seek over IDAT chunks instead, and interpret only the bounded eXIf chunk.
    pos = 33  # signature + IHDR chunk
    for _ in range(_MAX_CHUNKS):
        stream.seek(pos)
        chunk = stream.read(8)
        length = int.from_bytes(chunk[:4], "big")
        pos += 12 + length  # length, type, data, CRC
        if len(chunk) != 8 or pos > end:
            break
        if chunk[4:] == b"IEND":
            return width, height
        if chunk[4:] == b"eXIf":
            if length > _MAX_PREFIX:
                break
            from PIL import Image

            exif = Image.Exif()
            exif.load(stream.read(length))
            return (height, width) if exif.get(274) in (5, 6, 7, 8) else (width, height)
    return None


def _measure(stream: BinaryIO, length: int) -> tuple[int, int] | None:
    header = stream.read(30)
    if header.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") and len(header) == 30:
        return _png_size(stream, length, header)
    if header.startswith(b"RIFF") and header[8:12] == b"WEBP":
        # Pillow's WebP open requires the full input and allocates the canvas.
        # Use its header-only canvas check before giving it small complete files.
        from PIL.WebPImagePlugin import _get_size  # pyright: ignore[reportPrivateUsage]

        size = _get_size(header)
        if length > _MAX_PREFIX or not size or not _valid_size(*size):
            return None
    elif not header.startswith((b"\xff\xd8", b"GIF87a", b"GIF89a")):
        return None
    from PIL import Image

    prefix = header + stream.read(_MAX_PREFIX - len(header))
    with Image.open(io.BytesIO(prefix), formats=("JPEG", "GIF", "WEBP")) as image:
        if not _valid_size(*image.size):
            return None
        if image.width != image.height and image.getexif().get(274) in (5, 6, 7, 8):
            return image.height, image.width
        return image.size


def record_image_dimensions(path: Path) -> None:
    """Inspect a newly saved/staged owned image. Failure must not reject the media."""
    if path.suffix.lower() not in _SUFFIXES:
        return
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not info.st_size:
            return
        key = _file_key(path, info)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        with os.fdopen(os.open(path, flags), "rb", buffering=0) as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                return
            try:
                size = _measure(stream, info.st_size)
            except Exception:
                # Malformed plugin / EXIF data must not reject an ordinary save.
                return
            # Compare path snapshots: on Windows, lstat and fstat can report
            # different ctimes for the same unchanged file.
            if not size or key != _file_key(path, path.lstat()):
                return
        index = _index_path()
        index.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.close(os.open(index, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            if not stat.S_ISREG(index.lstat().st_mode):
                return
        with closing(sqlite3.connect(index, timeout=0.1)) as db, db:
            # This disposable index must survive restarts, not power loss. Do
            # not wait for a disk flush on the upload / generation save path.
            db.execute("PRAGMA synchronous = OFF")
            db.execute("CREATE TABLE IF NOT EXISTS dimensions (key BLOB UNIQUE, width INTEGER, height INTEGER)")
            inserted = db.execute("INSERT OR REPLACE INTO dimensions VALUES (?, ?, ?)", (key, *size)).lastrowid
            if inserted is not None and inserted > _MAX_RECORDS:
                db.execute("DELETE FROM dimensions WHERE rowid <= ?", (inserted - _MAX_RECORDS,))
        _lookup.cache_clear()
    except (OSError, ValueError, sqlite3.Error):
        pass
