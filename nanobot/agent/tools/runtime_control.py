from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, runtime_checkable

from nanobot.runtime_context import RuntimeContextBlock, wrap_runtime_context_lines
from nanobot.security.workspace_access import (
    WorkspaceSandboxStatus,
    WorkspaceScope,
    current_tool_workspace,
    workspace_sandbox_status,
)

if TYPE_CHECKING:
    from nanobot.agent.model_runtime import ModelRuntimeResolver
    from nanobot.agent.tools.context import RequestContext
    from nanobot.agent.tools.shell import ExecToolConfig
    from nanobot.agent.tools.web import WebToolsConfig
    from nanobot.config.live_settings import SettingsStore
    from nanobot.config.schema import ModelPresetConfig, ToolsConfig


RUNTIME_SNAPSHOT_KEYS = frozenset({
    "model",
    "model_preset",
    "model_presets",
    "max_iterations",
    "context_window_tokens",
    "workspace",
    "workspace_sandbox",
    "provider_retry_mode",
    "max_tool_result_chars",
    "tool_names",
    "web_config",
    "exec_config",
})


@dataclass(frozen=True, slots=True)
class RuntimeSnapshot:
    """Detached, allowlisted values available to self-inspection."""

    model: str
    model_preset: str | None
    model_presets: dict[str, dict[str, object]]
    max_iterations: int
    context_window_tokens: int
    workspace: Path
    provider_retry_mode: str
    max_tool_result_chars: int
    tool_names: list[str]
    web_config: dict[str, object]
    exec_config: dict[str, object]
    workspace_sandbox: dict[str, object]

    def as_mapping(self) -> Mapping[str, object]:
        """Return only the public runtime fields."""
        values: dict[str, object] = {
            "model": self.model,
            "model_preset": self.model_preset,
            "model_presets": self.model_presets,
            "max_iterations": self.max_iterations,
            "context_window_tokens": self.context_window_tokens,
            "workspace": self.workspace,
            "workspace_sandbox": self.workspace_sandbox,
            "provider_retry_mode": self.provider_retry_mode,
            "max_tool_result_chars": self.max_tool_result_chars,
            "tool_names": self.tool_names,
            "web_config": self.web_config,
            "exec_config": self.exec_config,
        }
        assert values.keys() == RUNTIME_SNAPSHOT_KEYS
        return values


@runtime_checkable
class RuntimeControl(Protocol):
    """The read-only runtime capability exposed to the inspection tool."""

    def snapshot(self) -> RuntimeSnapshot: ...


class _RuntimeControlTarget(Protocol):
    """Narrow structural dependency required by ``AgentRuntimeControl``."""

    settings_store: SettingsStore
    restrict_to_workspace: bool

    @property
    def workspace(self) -> Path: ...

    @property
    def tool_names(self) -> list[str]: ...


class AgentRuntimeControl:
    """Allowlisted adapter from agent-loop state to ``RuntimeControl``."""

    def __init__(
        self,
        target: _RuntimeControlTarget,
        *,
        runtime_resolver: ModelRuntimeResolver,
        tools_config: ToolsConfig,
    ) -> None:
        self.__target = target
        self.__runtime_resolver = runtime_resolver
        self.__tools_config = tools_config

    def _workspace_sandbox(self, scope: WorkspaceScope | None = None) -> WorkspaceSandboxStatus:
        target = self.__target
        workspace = current_tool_workspace(
            target.workspace,
            restrict_to_workspace=target.restrict_to_workspace,
            sandbox_restricts_workspace=bool(self.__tools_config.exec.sandbox),
            scope=scope,
        )
        assert workspace.project_path is not None
        return workspace_sandbox_status(
            workspace=workspace.project_path,
            restrict_to_workspace=workspace.restrict_to_workspace,
        )

    async def workspace_context(self, request: RequestContext) -> RuntimeContextBlock:
        """Append current access facts without changing the reusable prompt prefix."""
        status = self._workspace_sandbox(request.workspace_scope)
        # A valid directory can contain newlines or prompt delimiters. Keep it data.
        root = json.dumps(status.workspace_root, ensure_ascii=False)
        root = root.replace("[", "\\u005b").replace("]", "\\u005d")
        lines = [f"Current project (JSON path): {root}"]
        if status.restrict_to_workspace:
            lines.append("File access: project and tool-specific allowed paths only.")
        if self.__tools_config.exec.sandbox:
            lines.append(
                "Shell sandbox configured; extra binds do not grant file-tool access."
            )
        return RuntimeContextBlock(source="workspace_access", content=wrap_runtime_context_lines(lines))

    def snapshot(self) -> RuntimeSnapshot:
        target = self.__target
        settings = target.settings_store.current
        runtime = self.__runtime_resolver.runtime
        return RuntimeSnapshot(
            model=runtime.model,
            model_preset=self.__runtime_resolver.model_preset,
            model_presets=_snapshot_model_presets(self.__runtime_resolver.model_presets),
            max_iterations=settings.max_tool_iterations,
            context_window_tokens=runtime.context_window_tokens,
            workspace=target.workspace,
            provider_retry_mode=settings.provider_retry_mode,
            max_tool_result_chars=settings.max_tool_result_chars,
            tool_names=list(target.tool_names),
            web_config=_snapshot_web_config(self.__tools_config.web),
            exec_config=_snapshot_exec_config(self.__tools_config.exec),
            workspace_sandbox=self._workspace_sandbox().as_dict(),
        )


def _snapshot_model_presets(
    presets: Mapping[str, ModelPresetConfig],
) -> dict[str, dict[str, object]]:
    return {
        name: {
            "model": preset.model,
            "provider": preset.provider,
            "max_tokens": preset.max_tokens,
            "context_window_tokens": preset.context_window_tokens,
            "temperature": preset.temperature,
            "reasoning_effort": preset.reasoning_effort,
        }
        for name, preset in presets.items()
    }


def _snapshot_web_config(config: WebToolsConfig) -> dict[str, object]:
    return {
        "enable": config.enable,
        "use_proxy": config.use_proxy,
        "user_agent": config.user_agent,
        "search": {
            "provider": config.search.provider,
            "base_url": config.search.base_url,
            "max_results": config.search.max_results,
            "timeout": config.search.timeout,
        },
        "fetch": {
            "use_jina_reader": config.fetch.use_jina_reader,
        },
    }


def _snapshot_exec_config(config: ExecToolConfig) -> dict[str, object]:
    return {
        "enable": config.enable,
        "max_runtime": config.max_runtime,
        "max_runtime_limit": config.max_runtime_limit,
        "idle_timeout": config.idle_timeout,
        "idle_action": config.idle_action,
        "timeout": config.max_runtime,
        "path_prepend": config.path_prepend,
        "path_append": config.path_append,
        "sandbox": config.sandbox,
        "sandbox_ro_binds": list(config.sandbox_ro_binds),
        "sandbox_rw_binds": list(config.sandbox_rw_binds),
        "allowed_env_keys": list(config.allowed_env_keys),
        "allow_patterns": list(config.allow_patterns),
        "deny_patterns": list(config.deny_patterns),
    }
