"""Claude model capability rules shared by the Anthropic and Bedrock providers."""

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
THINKING_DISABLE_MIN_VERSIONS = {
    "haiku": (5, 5),
    "opus": (5, 0),
    "sonnet": (5, 0),
}
# Claude Sonnet 5.5 turns thinking off with "between_tools" instead of "disabled".
BETWEEN_TOOLS_MIN_VERSIONS = {"sonnet": (5, 5)}
# These models cannot turn thinking off; the lowest effort is the closest match.
THINKING_ALWAYS_ON_MIN_VERSIONS = {"opus": (5, 5), "fable": (5, 1), "mythos": (5, 1)}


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
