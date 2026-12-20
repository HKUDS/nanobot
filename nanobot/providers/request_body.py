from typing import Any, cast


def merge_request_body(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """Merge nested request objects; other supplied values replace the defaults."""
    merged = dict(base)
    for key, value in override.items():
        previous = merged.get(key)
        if isinstance(previous, dict) and isinstance(value, dict):
            merged[key] = merge_request_body(cast(dict[str, Any], previous), cast(dict[str, Any], value))
        else:
            merged[key] = value
    return merged
