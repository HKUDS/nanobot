from __future__ import annotations

import hashlib
import io
import os
import sqlite3
import stat
import threading
from collections import OrderedDict
from contextlib import closing
from pathlib import Path
from typing import BinaryIO

from nanobot.config.paths import get_config_path

_VIDEO_SUFFIXES = {".mp4", ".mov", ".webm"}
_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif"} | _VIDEO_SUFFIXES
_MAX_PREFIX = 256 * 1024
_MAX_CHUNKS = 256
_MAX_PIXELS = 32_000_000
_MAX_SIDE = 65_535
_MAX_RECORDS = 16_384
_CACHE_MAX_ENTRIES = 2048

_CACHE_LOCK = threading.Lock()
_DIMENSION_CACHE: OrderedDict[tuple[Path, bytes], tuple[int, int]] = OrderedDict()
_INDEX_IDENTITY: dict[Path, tuple[int, int]] = {}


def _index_path() -> Path:
    return get_config_path().absolute().parent / "image-dimensions.sqlite3"


def media_file_key(path: Path, info: os.stat_result) -> bytes:
    identity = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    digest = hashlib.sha256(repr(identity).encode("ascii"))
    if not info.st_ino:
        digest.update(os.fsencode(os.path.normcase(path.resolve(strict=True))))
    return digest.digest()


def _valid_size(width: int, height: int) -> bool:
    return 0 < width <= _MAX_SIDE and 0 < height <= _MAX_SIDE and width * height <= _MAX_PIXELS


def _evict_index_locked(index: Path) -> None:
    if _INDEX_IDENTITY.pop(index, None) is None:
        return
    for cache_key in [entry for entry in _DIMENSION_CACHE if entry[0] == index]:
        del _DIMENSION_CACHE[cache_key]


def _evict_index(index: Path) -> None:
    with _CACHE_LOCK:
        _evict_index_locked(index)


def _cache_put(index: Path, db_identity: tuple[int, int], key: bytes, size: tuple[int, int]) -> None:
    cache_key = (index, key)
    with _CACHE_LOCK:
        previous = _INDEX_IDENTITY.get(index)
        if previous is not None and previous != db_identity:
            _evict_index_locked(index)
        _INDEX_IDENTITY[index] = db_identity
        _DIMENSION_CACHE[cache_key] = size
        _DIMENSION_CACHE.move_to_end(cache_key)
        while len(_DIMENSION_CACHE) > _CACHE_MAX_ENTRIES:
            _DIMENSION_CACHE.popitem(last=False)
        if len(_INDEX_IDENTITY) > _CACHE_MAX_ENTRIES:
            active_indices = {cached_index for cached_index, _ in _DIMENSION_CACHE}
            for stale_index in [candidate for candidate in _INDEX_IDENTITY if candidate not in active_indices]:
                del _INDEX_IDENTITY[stale_index]


def _lookup(index: Path, db_identity: tuple[int, int], key: bytes) -> tuple[int, int] | None:
    cache_key = (index, key)
    with _CACHE_LOCK:
        previous = _INDEX_IDENTITY.get(index)
        if previous is not None and previous != db_identity:
            _evict_index_locked(index)
            _INDEX_IDENTITY[index] = db_identity
        else:
            cached = _DIMENSION_CACHE.get(cache_key)
            if cached is not None:
                _DIMENSION_CACHE.move_to_end(cache_key)
                return cached
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True, timeout=0)) as db:
        row = db.execute("SELECT width, height FROM dimensions WHERE key = ?", (key,)).fetchone()
    if row and type(row[0]) is int and type(row[1]) is int and _valid_size(row[0], row[1]):
        size = (int(row[0]), int(row[1]))
        _cache_put(index, db_identity, key, size)
        return size
    return None


def read_media_dimensions(path: Path) -> tuple[int, int] | None:
    if path.suffix.lower() not in _SUFFIXES:
        return None
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode):
            index = _index_path()
            try:
                db_info = index.lstat()
            except OSError:
                _evict_index(index)
                return None
            if not stat.S_ISREG(db_info.st_mode):
                _evict_index(index)
                return None
            return _lookup(index, (db_info.st_dev, db_info.st_ino), media_file_key(path, info))
    except (OSError, ValueError, sqlite3.Error):
        pass
    return None


def _png_size(stream: BinaryIO, end: int, header: bytes) -> tuple[int, int] | None:
    width, height = int.from_bytes(header[16:20], "big"), int.from_bytes(header[20:24], "big")
    if not _valid_size(width, height):
        return None
    if width == height:
        return width, height
    pos = 33
    for _ in range(_MAX_CHUNKS):
        stream.seek(pos)
        chunk = stream.read(8)
        length = int.from_bytes(chunk[:4], "big")
        pos += 12 + length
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


def record_media_dimensions(path: Path) -> None:
    if path.suffix.lower() not in _SUFFIXES:
        return
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not info.st_size:
            return
        key = media_file_key(path, info)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        with os.fdopen(os.open(path, flags), "rb", buffering=0) as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                return
            try:
                if path.suffix.lower() in _VIDEO_SUFFIXES:
                    from nanobot.utils.video_dimensions import video_dimensions

                    size = video_dimensions(stream, info.st_size)
                else:
                    size = _measure(stream, info.st_size)
            except Exception:
                return
            # Windows lstat and fstat can disagree on ctime for the same unchanged file.
            if not size or not _valid_size(*size) or key != media_file_key(path, path.lstat()):
                return
        index = _index_path()
        index.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.close(os.open(index, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            if not stat.S_ISREG(index.lstat().st_mode):
                return
        with closing(sqlite3.connect(index, timeout=0.1)) as db, db:
            db.execute("PRAGMA synchronous = OFF")
            db.execute("CREATE TABLE IF NOT EXISTS dimensions (key BLOB UNIQUE, width INTEGER, height INTEGER)")
            inserted = db.execute("INSERT OR REPLACE INTO dimensions VALUES (?, ?, ?)", (key, *size)).lastrowid
            if inserted is not None and inserted > _MAX_RECORDS:
                db.execute("DELETE FROM dimensions WHERE rowid <= ?", (inserted - _MAX_RECORDS,))
        db_info = index.lstat()
        if stat.S_ISREG(db_info.st_mode):
            _cache_put(index, (db_info.st_dev, db_info.st_ino), key, size)
    except (OSError, ValueError, sqlite3.Error):
        pass
