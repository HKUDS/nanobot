from typing import Any, cast


def merge_request_body(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in override.items():
        previous = merged.get(key)
        merged[key] = merge_request_body(cast(dict[str, Any], previous), cast(dict[str, Any], value)) if isinstance(previous, dict) and isinstance(value, dict) else value
    return merged
