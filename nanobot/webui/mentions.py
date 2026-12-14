"""Bound and sanitize structured integration mentions from WebUI clients."""

import re
from typing import Any, cast

MENTION_NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$", re.IGNORECASE)


def _clip(value: object, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    return value.strip()[:limit] or None


def mention_rows(
    raw: list[object], fields: tuple[str, ...], *, known: set[str] | None = None, allow_bools: bool = False,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for value in raw[:8]:
        if not isinstance(value, dict):
            continue
        item = cast(dict[str, object], value)
        name = _clip(item.get("name"), 64)
        if not name or not MENTION_NAME.match(name):
            continue
        key = name.lower()
        if key in seen or (known is not None and key not in known):
            continue
        seen.add(key)
        row: dict[str, Any] = {"name": key}
        for field in fields:
            attr = item.get(field)
            if allow_bools and isinstance(attr, bool):
                row[field] = attr
            elif text := _clip(attr, 512 if field == "logo_url" else 160):
                row[field] = text
        rows.append(row)
    return rows
