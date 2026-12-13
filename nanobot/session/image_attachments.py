"""Durable user image blocks and their model-facing replay projection."""

from __future__ import annotations

import base64
import re
from collections.abc import Sequence
from hashlib import sha256
from pathlib import Path
from typing import Any, TypedDict, cast

from nanobot.config.paths import get_data_dir
from nanobot.providers.image_input import REPLAYED_IMAGE_META
from nanobot.session.message_content import IMAGE_ATTACHMENT_TYPE
from nanobot.utils.atomic_file import atomic_write_text, io_path, read_atomic_bytes
from nanobot.utils.helpers import image_placeholder_text

_IMAGE_ID = re.compile(r"[0-9a-f]{64}")
IMAGE_UNAVAILABLE = "[Previous image unavailable]"


class ImageAttachment(TypedDict):
    type: str
    id: str


def image_source_block(path: str) -> dict[str, Any]:
    """Pair a vision block with its tool input, distinct from user-authored text."""
    return {"type": "text", "text": image_placeholder_text(path), "_meta": {"image_source": True}}


def _inline_url(block: dict[str, object]) -> str | None:
    image = block.get("image_url")
    if block.get("type") != "image_url" or not isinstance(image, dict):
        return None
    url = cast(dict[str, object], image).get("url")
    return url if isinstance(url, str) and url.startswith("data:image/") else None


def persist_user_image_blocks(content: Sequence[object], *, store_images: bool = True) -> list[object]:
    """Keep sources in the message's media field, never in the caption."""
    stored: list[object] = []
    for value in content:
        block = cast(dict[str, object], value) if isinstance(value, dict) else {}
        if block.get("_meta") == {"image_source": True}:
            continue
        url = _inline_url(block) if store_images else None
        if url is None:
            stored.append(cast(object, value))
            continue
        image_id = sha256(url.encode("ascii")).hexdigest()
        directory = io_path(get_data_dir() / "session-images")
        path = directory / image_id
        if not path.is_file():
            directory.mkdir(mode=0o700, exist_ok=True)
            atomic_write_text(path, url)
        ref: ImageAttachment = {"type": IMAGE_ATTACHMENT_TYPE, "id": image_id}
        stored.append(ref)
    return stored


def replay_user_image_blocks(content: Sequence[object], media: Sequence[str] = ()) -> list[object]:
    """Materialize the selected user blocks for a model request."""
    replay: list[object] = []
    sources = iter(media)
    for value in content:
        block = cast(dict[str, object], value) if isinstance(value, dict) else {}
        if block.get("type") not in (IMAGE_ATTACHMENT_TYPE, "image_url"):
            replay.append(cast(object, value))
            continue
        path = next(sources, None)
        if block.get("type") == IMAGE_ATTACHMENT_TYPE:
            url = _load_image(block.get("id"))
            if url is None:
                replay.append({"type": "text", "text": IMAGE_UNAVAILABLE})
                continue
            block = {"type": "image_url", "image_url": {"url": url}}
        else:
            # Temporary sessions keep their images in memory only.
            url = _inline_url(block)
        if isinstance(path, str) and url and _matches_source(path, url):
            replay.append(image_source_block(path))
        replay.append({**block, "_meta": {REPLAYED_IMAGE_META: True}})
    return replay


def _matches_source(path: str, url: str) -> bool:
    """A borrowed file can be removed or replaced while the snapshot stays valid."""
    source = Path(path)
    offset = url.find(",") + 1
    if not offset or not url.endswith(";base64,", 0, offset):
        return False
    try:
        if not source.is_absolute() or not source.is_file() or source.is_symlink():
            return False
        # Whole base64 triples keep the comparison bounded even for large local images.
        with source.open("rb") as stream:
            while chunk := stream.read(3 * 64 * 1024):
                encoded = base64.b64encode(chunk).decode("ascii")
                if not url.startswith(encoded, offset):
                    return False
                offset += len(encoded)
        return offset == len(url)
    except (OSError, ValueError):
        return False


def _load_image(image_id: object) -> str | None:
    if not isinstance(image_id, str) or not _IMAGE_ID.fullmatch(image_id):
        return None
    try:
        path = io_path(get_data_dir() / "session-images" / image_id)
        if not path.is_file():
            return None
        data = read_atomic_bytes(path)
        if data.startswith(b"data:image/") and sha256(data).hexdigest() == image_id:
            return data.decode("ascii")
    except (OSError, UnicodeError):
        pass
    return None
