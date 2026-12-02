"""Live scalar settings for one gateway. Resource lifecycles belong to their owners."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, fields, replace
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

    @classmethod
    def from_defaults(cls, defaults: AgentDefaults, restart_mode: str) -> SettingsSnapshot:
        return cls(
            max_tool_iterations=defaults.max_tool_iterations,
            max_tool_result_chars=defaults.max_tool_result_chars,
            provider_retry_mode=defaults.provider_retry_mode,
            session_ttl_minutes=defaults.session_ttl_minutes,
            tool_hint_max_length=defaults.tool_hint_max_length,
            dream_model_preset=defaults.dream.model_override,
            restart_mode=restart_mode,
        )


_PATHS = {field.name: f"agents.defaults.{field.name}" for field in fields(SettingsSnapshot)}
_PATHS.update(dream_model_preset="agents.defaults.dream.model_override", restart_mode="gateway.restart_mode")


class SettingsStore:
    """Publish one immutable snapshot at a time; readers may retain it across awaits."""

    def __init__(self, initial: SettingsSnapshot) -> None:
        self._current = initial
        self._writer = Lock()

    @classmethod
    def from_defaults(cls, settings: AgentDefaults, restart_mode: str = "auto") -> SettingsStore:
        return cls(SettingsSnapshot.from_defaults(settings, restart_mode))

    @property
    def current(self) -> SettingsSnapshot:
        return self._current

    def update(self, transform: Callable[[SettingsSnapshot], SettingsSnapshot]) -> None:
        """Apply a synchronous, side-effect-free transformation to the latest snapshot."""
        with self._writer:
            self._current = transform(self._current)

    def apply_config(self, config: Config, paths: frozenset[str]) -> frozenset[str]:
        """Merge just the persisted changes so unrelated runtime overrides survive."""
        selected = {name: path for name, path in _PATHS.items() if path in paths}
        if selected:
            target = SettingsSnapshot.from_defaults(config.agents.defaults, config.gateway.restart_mode)
            changes = {name: getattr(target, name) for name in selected}
            self.update(lambda previous: replace(previous, **changes))
        return frozenset(selected.values())
