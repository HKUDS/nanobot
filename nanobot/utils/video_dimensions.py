"""Read display hints from track headers, never decoding or buffering video frames."""

from __future__ import annotations

import struct
from typing import BinaryIO


def _vint(stream: BinaryIO, *, identifier: bool) -> int:
    # EBML IDs keep their length bit; sizes strip it and reserve all-ones for unknown.
    first = stream.read(1)[0]
    extra = 8 - first.bit_length()
    if extra >= (4 if identifier else 8):
        raise ValueError("invalid EBML integer")
    value = (first << (8 * extra)) | int.from_bytes(stream.read(extra), "big")
    if identifier:
        return value
    mask = (1 << (7 * (extra + 1))) - 1
    value &= mask
    return -1 if value == mask else value


def _track_size(header: bytes) -> tuple[int, int] | None:
    # tkhd v1 widens three timestamps. The matrix precedes 16.16 display dimensions.
    if header[0] not in (0, 1):
        return None
    offset = 52 if header[0] else 40
    a, b, c, d, width, height = struct.unpack_from(">ii4xii16xII", header, offset)
    if not width or not height:  # Audio tracks have no display area.
        return None
    if a == d == 0 and b and c:
        width, height = height, width
    return width >> 16, height >> 16


def video_dimensions(stream: BinaryIO, length: int) -> tuple[int, int] | None:
    webm = stream.read(4) == b"\x1a\x45\xdf\xa3"
    stream.seek(0)
    # Descend only through Segment/Tracks/TrackEntry/Video or moov/trak/tkhd.
    # One global header budget bounds seeks even for many tracks or empty boxes.
    path = (0x18538067, 0x1654AE6B, 0xAE, 0xE0) if webm else (b"moov", b"trak")
    ends = [length]
    fields: dict[int, int] = {}
    for _ in range(256):
        start = stream.tell()
        while ends and start == ends[-1]:
            if webm and len(ends) == len(path) + 1:
                # WebM DisplayWidth/Height default to PixelWidth/Height.
                width = fields.get(0x54B0) or fields.get(0xB0)
                height = fields.get(0x54BA) or fields.get(0xBA)
                if width and height:
                    return width, height
                fields.clear()
            ends.pop()
        if not ends:
            break
        if webm:
            kind = _vint(stream, identifier=True)
            size = _vint(stream, identifier=False)
            end = ends[-1] if size == -1 else stream.tell() + size
        else:
            size, kind = struct.unpack(">I4s", stream.read(8))
            if size == 1:
                size, = struct.unpack(">Q", stream.read(8))
            end = start + size if size else ends[-1]
        payload = end - stream.tell()
        if payload < 0 or end > ends[-1]:
            return None
        depth = len(ends) - 1
        if depth < len(path) and kind == path[depth]:
            ends.append(end)
            continue
        if depth == len(path):
            if webm and kind in (0xB0, 0xBA, 0x54B0, 0x54BA) and 0 < payload <= 8:
                fields[kind] = int.from_bytes(stream.read(payload), "big")
            elif kind == b"tkhd" and payload >= 84:
                if dimensions := _track_size(stream.read(min(payload, 96))):
                    return dimensions
        stream.seek(end)
    return None
