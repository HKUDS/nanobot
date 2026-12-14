from __future__ import annotations

from functools import lru_cache
from typing import Any, Literal, overload

from pydantic.alias_generators import to_camel

_store_key = lru_cache(maxsize=128)(to_camel)


def get_camel_snake(
    data: dict[str, Any],
    camel: str,
    snake: str,
    default: Any = None,
) -> Any:
    """Prefer camelCase store keys, fall back to snake_case (asdict / hand-edits)."""
    if camel in data:
        return data[camel]
    return data.get(snake, default)


def store_value(data: dict[str, Any], name: str, default: Any = None) -> Any:
    return get_camel_snake(data, _store_key(name), name, default)


def store_fields(record: object, *names: str) -> dict[str, Any]:
    """Project named model fields without transforming caller-owned metadata."""
    return {_store_key(name): getattr(record, name) for name in names}


@overload
def store_int(data: dict[str, Any], name: str, default: Literal[None]) -> int | None: ...


@overload
def store_int(data: dict[str, Any], name: str, default: int = 0) -> int: ...


def store_int(data: dict[str, Any], name: str, default: int | None = 0) -> int | None:
    value = store_value(data, name)
    return default if value is None or value == "" else int(value)
