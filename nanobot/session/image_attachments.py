"""Durable user image blocks and their model-facing replay projection."""

from __future__ import annotations

import re
from collections.abc import Sequence
from hashlib import sha256
from typing import Any, NotRequired, TypedDict, cast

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
    _meta: NotRequired[dict[str, int]]


def image_source_block(path: str) -> dict[str, Any]:
    """Pair a vision block with its tool input, distinct from user-authored text."""
    return {"type": "text", "text": image_placeholder_text(path), "_meta": {"image_source": True}}


def _media_index(block: dict[str, object]) -> int | None:
    meta = block.get("_meta")
    index = cast(dict[str, object], meta).get("media_index") if isinstance(meta, dict) else None
    return index if isinstance(index, int) else None


def persist_user_image_blocks(content: Sequence[object], *, store_images: bool = True) -> list[object]:
    """Keep sources in the message's media field, never in the caption."""
    stored: list[object] = []
    for value in content:
        block = cast(dict[str, object], value) if isinstance(value, dict) else {}
        if block.get("_meta") == {"image_source": True}:
            continue
        image = block.get("image_url") if store_images else None
        url = cast(dict[str, object], image).get("url") if isinstance(image, dict) else None
        if block.get("type") != "image_url" or not isinstance(url, str) or not url.startswith("data:image/"):
            stored.append(cast(object, value))
            continue
        image_id = sha256(url.encode("ascii")).hexdigest()
        directory = io_path(get_data_dir() / "session-images")
        path = directory / image_id
        if not path.is_file():
            directory.mkdir(mode=0o700, exist_ok=True)
            atomic_write_text(path, url)
        ref: ImageAttachment = {"type": IMAGE_ATTACHMENT_TYPE, "id": image_id}
        if (index := _media_index(block)) is not None:
            ref["_meta"] = {"media_index": index}
        stored.append(ref)
    return stored


def replay_user_image_blocks(content: Sequence[object], media: Sequence[str] = ()) -> list[object]:
    """Materialize the selected user blocks for a model request."""
    replay: list[object] = []
    position = 0
    for value in content:
        block = cast(dict[str, object], value) if isinstance(value, dict) else {}
        if block.get("type") not in (IMAGE_ATTACHMENT_TYPE, "image_url"):
            replay.append(cast(object, value))
            continue
        index = _media_index(block)
        if index is None:
            index = position
        position += 1
        if block.get("type") == IMAGE_ATTACHMENT_TYPE:
            url = _load_image(block.get("id"))
            if url is None:
                replay.append({"type": "text", "text": IMAGE_UNAVAILABLE})
                continue
            block = {"type": "image_url", "image_url": {"url": url}}
        # Replay the original prefix, independent of changes to the file on disk.
        path = media[index] if 0 <= index < len(media) else None
        if isinstance(path, str) and path:
            replay.append(image_source_block(path))
        replay.append({**block, "_meta": {REPLAYED_IMAGE_META: True}})
    return replay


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
