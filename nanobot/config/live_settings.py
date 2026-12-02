"""Live scalar settings for one gateway. Resource lifecycles belong to their owners."""
from __future__ import annotations

from dataclasses import dataclass, replace
from operator import attrgetter
from threading import Lock

from nanobot.config.schema import AgentDefaults, Config


@dataclass(frozen=True, slots=True)
class SettingsSnapshot:
    max_tool_iterations: int
    max_tool_result_chars: int
    provider_retry_mode: str
    session_ttl_minutes: int
    tool_hint_max_length: int
    dream_model_preset: str | None
    restart_mode: str


# These paths are also the acknowledgement keys reported to the settings coordinator.
_FIELDS = {
    "agents.defaults.max_tool_iterations": "max_tool_iterations",
    "agents.defaults.max_tool_result_chars": "max_tool_result_chars",
    "agents.defaults.provider_retry_mode": "provider_retry_mode",
    "agents.defaults.session_ttl_minutes": "session_ttl_minutes",
    "agents.defaults.tool_hint_max_length": "tool_hint_max_length",
    "agents.defaults.dream.model_override": "dream_model_preset",
    "gateway.restart_mode": "restart_mode",
}


class SettingsStore:
    """Publish one immutable snapshot at a time; readers may retain it across awaits."""

    def __init__(self, initial: SettingsSnapshot) -> None:
        self._current = initial
        self._writer = Lock()

    @classmethod
    def from_defaults(cls, settings: AgentDefaults, restart_mode: str = "auto") -> SettingsStore:
        return cls(SettingsSnapshot(
            max_tool_iterations=settings.max_tool_iterations,
            max_tool_result_chars=settings.max_tool_result_chars,
            provider_retry_mode=settings.provider_retry_mode,
            session_ttl_minutes=settings.session_ttl_minutes,
            tool_hint_max_length=settings.tool_hint_max_length,
            dream_model_preset=settings.dream.model_override,
            restart_mode=restart_mode,
        ))

    @property
    def current(self) -> SettingsSnapshot:
        return self._current

    def update(self, **changes: int | str | None) -> None:
        with self._writer:
            self._current = replace(self._current, **changes)

    def apply_config(self, config: Config, paths: frozenset[str]) -> frozenset[str]:
        """Merge just the persisted changes so unrelated runtime overrides survive."""
        selected = paths.intersection(_FIELDS)
        if selected:
            self.update(**{_FIELDS[path]: attrgetter(path)(config) for path in selected})
        return selected
