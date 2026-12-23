from __future__ import annotations

import re

_CLAUDE_MODEL_VERSION = re.compile(
    r"claude-(?P<family>[a-z]+)-(?P<major>\d+)"
    r"(?:-(?P<minor>\d{1,2})(?=-|$))?"
)
ADAPTIVE_ONLY_MIN_VERSIONS = {
    "haiku": (5, 5),
    "opus": (4, 7),
    "sonnet": (5, 0),
    "fable": (5, 0),
    "mythos": (5, 0),
}
_THINKING_DISABLE_MIN_VERSIONS = {
    "haiku": (5, 5),
    "opus": (5, 0),
    "sonnet": (5, 0),
}
_THINKING_ALWAYS_ON_MIN_VERSIONS = {
    "opus": (5, 5), "sonnet": (5, 6), "fable": (5, 1), "mythos": (5, 1),
}


def model_version_at_least(
    model_name: str,
    minimum_versions: dict[str, tuple[int, int]],
) -> bool:
    match = _CLAUDE_MODEL_VERSION.search(model_name.lower())
    if match is None:
        return False
    minimum = minimum_versions.get(match.group("family"))
    if minimum is None:
        return False
    version = (int(match.group("major")), int(match.group("minor") or 0))
    return version >= minimum


def resolve_thinking_effort(model_name: str, reasoning_effort: str | None) -> tuple[str | None, str | None]:
    """Return the effective effort and the explicit thinking-off type, if needed."""
    effort = reasoning_effort.lower() if reasoning_effort else None
    if effort != "none":
        return effort, None
    # Only Sonnet 5.5 accepts between_tools. From 5.6 on, neither off mode is valid.
    if model_version_at_least(model_name, _THINKING_ALWAYS_ON_MIN_VERSIONS):
        return "low", None
    if model_version_at_least(model_name, {"sonnet": (5, 5)}):
        return None, "between_tools"
    if model_version_at_least(model_name, _THINKING_DISABLE_MIN_VERSIONS):
        return None, "disabled"
    return effort, None
