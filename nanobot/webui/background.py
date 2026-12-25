from __future__ import annotations

import hashlib
import io
import json
import os
import re
import tempfile
import warnings
from pathlib import Path
from typing import TypeGuard, cast

from PIL import Image, ImageOps, UnidentifiedImageError

MAX_PIXELS = 32_000_000
MAX_BYTES = 6 * 1024 * 1024
FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}
# The image in use is `background.png`. Images used before it wait in
# `backgrounds/`, named by their content, next to a small preview of each.
MAX_USED = 12
PREVIEW_SIZE = (416, 256)
_IMAGE_ID = re.compile(r"[0-9a-f]{32}")


def _current(directory: Path) -> Path:
    return directory / "background.png"


def _used(directory: Path, image_id: str, suffix: str = ".png") -> Path:
    if not _IMAGE_ID.fullmatch(image_id):
        raise ValueError("Invalid background id")
    return directory / "backgrounds" / f"{image_id}{suffix}"


def _id_of(path: Path) -> str | None:
    try:
        with path.open("rb") as file:
            return hashlib.file_digest(file, "sha256").hexdigest()[:32]
    except FileNotFoundError:
        return None


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".{path.stem}-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _preview_of(image: Image.Image) -> bytes:
    small = ImageOps.fit(image, PREVIEW_SIZE, Image.Resampling.LANCZOS)
    out = io.BytesIO()
    small.save(out, format="WEBP", quality=80)
    return out.getvalue()


def _put_aside(directory: Path) -> None:
    """Keep the image in use before another one takes its place."""
    image_id = _id_of(_current(directory))
    if image_id is None:
        return
    kept = _used(directory, image_id)
    kept.parent.mkdir(parents=True, exist_ok=True)
    os.replace(_current(directory), kept)


def list_backgrounds(directory: Path) -> list[dict[str, str | bool]]:
    """Every image that was put behind the page, the newest first."""
    current = _id_of(_current(directory))
    found = {
        path.stem: path
        for path in (directory / "backgrounds").glob("*.png")
        if _IMAGE_ID.fullmatch(path.stem)
    }
    if current is not None:
        found[current] = _current(directory)
    newest = sorted(found, key=lambda image_id: (-found[image_id].stat().st_mtime_ns, image_id))
    return [{"id": image_id, "current": image_id == current} for image_id in newest]


def load_background_preview(directory: Path, image_id: str) -> bytes:
    try:
        return _used(directory, image_id, ".webp").read_bytes()
    except FileNotFoundError:
        # An image from before previews were kept. Not written here: a read
        # must not bring back what is being deleted.
        source = _used(directory, image_id)
        if not source.exists() and _id_of(_current(directory)) == image_id:
            source = _current(directory)
        with Image.open(source) as image:
            return _preview_of(image)


def choose_background(directory: Path, image_id: str) -> None:
    chosen = _used(directory, image_id)
    if _id_of(_current(directory)) == image_id:
        return
    if not chosen.exists():
        raise ValueError("Background not found")
    _put_aside(directory)
    os.replace(chosen, _current(directory))


def delete_background(directory: Path, image_id: str | None = None) -> None:
    """Delete one image for good, or the one in use when none is named."""
    current = _id_of(_current(directory))
    gone = image_id or current
    if gone is None:
        return
    for suffix in (".png", ".webp"):
        _used(directory, gone, suffix).unlink(missing_ok=True)
    if gone == current:
        _current(directory).unlink(missing_ok=True)


def _forget_oldest(directory: Path) -> None:
    for image in list_backgrounds(directory)[MAX_USED:]:
        if not image["current"]:
            delete_background(directory, str(image["id"]))


def save_background(directory: Path, source: Path | bytes, mime: str) -> None:
    if mime not in FORMATS or (source.stat().st_size if isinstance(source, Path) else len(source)) > MAX_BYTES:
        raise ValueError("Unsupported or oversized background")
    image_source = source if isinstance(source, Path) else io.BytesIO(source)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(image_source) as image:
                if (image.format != FORMATS[mime] or image.width * image.height > MAX_PIXELS
                        or getattr(image, "n_frames", 1) != 1):
                    raise ValueError("Invalid background image")
                image.load()
                image = ImageOps.exif_transpose(image)
                clean = image.convert("RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB")
                out = io.BytesIO()
                clean.save(out, format="PNG")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ValueError("Invalid background image") from exc
    data = out.getvalue()
    image_id = hashlib.sha256(data).hexdigest()[:32]
    _write(_used(directory, image_id, ".webp"), _preview_of(clean))
    _put_aside(directory)
    _write(_current(directory), data)
    # The same image may have been used before.
    _used(directory, image_id).unlink(missing_ok=True)
    _forget_oldest(directory)


def _valid_blur(blur: object) -> TypeGuard[int]:
    return type(blur) is int and 0 <= blur <= 20


def _valid_veil(veil: object) -> TypeGuard[int]:
    return type(veil) is int and 0 <= veil <= 100


def load_background_style(directory: Path) -> dict[str, int]:
    default = {"blur": 5, "veil": 88}
    try:
        value = json.loads((directory / "background-style").read_text(encoding="utf-8"))
    except (FileNotFoundError, UnicodeDecodeError, ValueError):
        return default
    if not isinstance(value, dict):
        return default
    style = cast(dict[str, object], value)
    blur, veil = style.get("blur"), style.get("veil")
    return {
        "blur": blur if _valid_blur(blur) else default["blur"],
        "veil": veil if _valid_veil(veil) else default["veil"],
    }


def save_background_style(directory: Path, blur: object, veil: object) -> None:
    if not _valid_blur(blur) or not _valid_veil(veil):
        raise ValueError("Invalid background style")
    data = json.dumps({"blur": blur, "veil": veil}, separators=(",", ":")).encode("ascii")
    _write(directory / "background-style", data)
