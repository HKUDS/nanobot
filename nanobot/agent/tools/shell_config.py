from collections.abc import Mapping
from typing import Literal, cast

from pydantic import AliasChoices, Field, model_validator

from nanobot.config_base import Base


class JevGuardConfig(Base):
    """Optional Jev shell-command safeguard configuration."""

    enabled: bool = False
    model: str = "~typesafe/jev-latest"
    threshold: float = Field(default=0.5, ge=0, le=1)
    timeout_s: float = Field(default=15.0, gt=0, le=120)
    batch_size: int = Field(default=16, ge=1, le=32)
    on_error: Literal["block", "allow"] = "block"


class ExecToolConfig(Base):
    """Shell exec tool configuration."""
    enable: bool = True
    max_runtime: int = Field(
        default=3600, ge=0,
        validation_alias=AliasChoices("maxRuntime", "max_runtime", "timeout"),
    )
    max_runtime_limit: int = Field(default=86400, gt=0)
    idle_timeout: int = Field(default=300, ge=0)
    idle_action: Literal["report", "terminate"] = "report"
    path_prepend: str = ""
    path_append: str = ""
    sandbox: str = ""
    sandbox_launcher: str = ""
    sandbox_ro_binds: list[str] = Field(default_factory=list)
    sandbox_rw_binds: list[str] = Field(default_factory=list)
    allowed_env_keys: list[str] = Field(default_factory=list)
    allow_patterns: list[str] = Field(default_factory=list)
    deny_patterns: list[str] = Field(default_factory=list)
    jev_guard: JevGuardConfig = Field(default_factory=JevGuardConfig)

    @model_validator(mode="before")
    @classmethod
    def _reject_runtime_alias_conflict(cls, value: object) -> object:
        if isinstance(value, Mapping):
            value = cast(Mapping[object, object], value)
            if "timeout" in value and ("maxRuntime" in value or "max_runtime" in value):
                raise ValueError("Use maxRuntime or legacy timeout, not both")
        return value

    @property
    def timeout(self) -> int:
        return self.max_runtime

    @timeout.setter
    def timeout(self, value: int) -> None:
        self.max_runtime = value
