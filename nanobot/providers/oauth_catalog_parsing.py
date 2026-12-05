"""Field readers for the JSON model catalogs returned by OAuth providers."""

from collections.abc import Iterator
from typing import Any, cast

from nanobot.providers.registry import ProviderModelSpec, find_by_name


def fallback_models(provider_name: str) -> tuple[ProviderModelSpec, ...]:
    spec = find_by_name(provider_name)
    assert spec is not None
    return spec.builtin_models


def fallback_by_wire_id(provider_name: str) -> dict[str, ProviderModelSpec]:
    return {model.id.split("/", 1)[-1]: model for model in fallback_models(provider_name)}


def mapping(value: object) -> dict[str, Any]:
    return cast(dict[str, Any], value) if isinstance(value, dict) else {}


def model_rows(value: object) -> Iterator[dict[str, Any]]:
    if isinstance(value, list):
        for row in cast(list[object], value):
            if isinstance(row, dict):
                yield cast(dict[str, Any], row)


def first_text(row: dict[str, Any], *keys: str) -> str:
    for key in keys:
        value = row.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def positive_int(row: dict[str, Any], *keys: str) -> int | None:
    for key in keys:
        value = row.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return int(value)
    return None


def reasoning_efforts(value: object, *object_keys: str) -> tuple[str, ...]:
    if not isinstance(value, list):
        return ()
    efforts: list[str] = []
    for item in cast(list[object], value):
        effort = item.strip() if isinstance(item, str) else first_text(mapping(item), *object_keys)
        if effort and effort not in efforts:
            efforts.append(effort)
    return tuple(efforts)
