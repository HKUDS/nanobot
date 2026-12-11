# Tool.execute accepts heterogeneous schemas.
# pyright: reportIncompatibleMethodOverride=false

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, cast

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.learn_about_runtime_config import LearnAboutRuntimeToolConfig
from nanobot.agent.tools.runtime_control import RuntimeControl

if TYPE_CHECKING:
    from nanobot.agent.tools.context import ToolContext


class LearnAboutRuntimeTool(Tool):
    """Read allowlisted runtime facts for the current turn."""

    config_key = "learn_about_runtime"

    @classmethod
    def config_cls(cls) -> type[LearnAboutRuntimeToolConfig]:
        return LearnAboutRuntimeToolConfig

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.runtime_control is not None and ctx.config.learn_about_runtime.enable

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        if ctx.runtime_control is None:
            raise RuntimeError("LearnAboutRuntimeTool requires a runtime snapshot capability")
        return cls(ctx.runtime_control)

    _OVERVIEW = (
        "max_iterations", "context_window_tokens", "model", "model_preset",
        "workspace", "workspace_sandbox", "provider_retry_mode", "max_tool_result_chars",
        "web_config", "exec_config",
    )
    _BLOCKED = frozenset({
        "bus", "provider", "runtime_resolver", "_running", "tools", "_runtime_vars",
        "runner", "sessions", "consolidator", "subagents", "dream", "auto_compact", "context",
        "commands", "_pending_queues", "_session_locks", "_active_tasks", "_background_tasks",
        "restrict_to_workspace", "channels_config", "_concurrency_gate", "_extra_hooks",
        "_hook_factories", "func_globals", "func_code",
    })
    _SENSITIVE_NAMES = frozenset({
        "api_key", "secret", "password", "token", "credential",
        "private_key", "access_token", "refresh_token", "auth",
    })

    def __init__(self, runtime_control: RuntimeControl) -> None:
        self._runtime_control = runtime_control

    def __deepcopy__(self, memo: dict[int, Any]) -> LearnAboutRuntimeTool:
        # Keep the live snapshot source; never copy the agent loop.
        return type(self)(self._runtime_control)

    @property
    def name(self) -> str:
        return self.config_key

    @property
    def read_only(self) -> bool:
        return True

    @property
    def description(self) -> str:
        return (
            "Inspect runtime state: omit key for an overview or use a dot-path. "
            "workspace_sandbox shows the current project and file access restriction; "
            "exec_config shows shell sandbox settings and binds. Shell binds do not grant "
            "file-tool access; OS permissions still apply. workspace is the agent directory, "
            "not the current project or an access grant."
        )

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "key": {
                    "type": "string",
                    "description": "Runtime field or dot-path, e.g. model, model_presets, "
                    "tool_names, web_config.enable, request.channel, request.chat_id, "
                    "or request.sender_id.",
                },
            },
            "additionalProperties": False,
        }

    @staticmethod
    def _format_value(key: str, value: object) -> str:
        if isinstance(value, Mapping):
            mapping = cast(Mapping[str, object], value)
            if key != "workspace_sandbox" and (len(mapping) > 5 or len(repr(mapping)) > 200):
                keys = list(mapping)
                preview = ", ".join(keys[:15])
                suffix = ", ..." if len(keys) > 15 else ""
                return f"{key}: {{{preview}{suffix}}}"
        if isinstance(value, (list, tuple)):
            sequence = cast(list[object] | tuple[object, ...], value)
            if len(sequence) > 20:
                return f"{key}: [{len(sequence)} items]"
        return f"{key}: {value!r}"

    async def execute(self, key: str | None = None) -> str:
        request = current_request_context()
        if key == "request" or (key is not None and key.startswith("request.")):
            if request is None:
                return ToolResult.error("Error: current request context is unavailable")
            routing = {
                "channel": request.channel,
                "chat_id": request.chat_id,
                "sender_id": request.sender_id,
            }
            if key == "request":
                return self._format_value(key, routing)
            field = key.removeprefix("request.")
            if field not in routing:
                return ToolResult.error(f"Error: '{key}' not found")
            return self._format_value(key, routing[field])

        # The turn's admitted model can differ from the loop's current default.
        admitted: dict[str, object] = {}
        if request is not None and request.runtime is not None:
            admitted = {
                "model": request.runtime.model,
                "model_preset": request.runtime.model_preset,
                "context_window_tokens": request.runtime.context_window_tokens,
            }
            if key is not None and key in admitted:
                return self._format_value(key, admitted[key])

        snapshot = self._runtime_control.snapshot().as_mapping()
        if key is None:
            return "\n".join(self._format_value(k, admitted.get(k, snapshot[k])) for k in self._OVERVIEW)

        return self._read_path(key, snapshot)

    def _read_path(self, key: str, value: object) -> str:
        # Traverse only detached mappings, never attributes on the loop or config.
        for part in key.split("."):
            blocked = part in self._BLOCKED and key != "workspace_sandbox.restrict_to_workspace"
            if blocked or part.startswith("__") or part.lower() in self._SENSITIVE_NAMES:
                return ToolResult.error(f"Error: '{part}' is not accessible")
            if not isinstance(value, Mapping) or part not in value:
                return ToolResult.error(f"Error: '{part}' not found")
            value = cast(Mapping[str, object], value)[part]
        return self._format_value(key, value)
