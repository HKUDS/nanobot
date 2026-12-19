from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, TypeGuard, cast

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import BACKGROUND_CHECK_META, ContextAware, current_request_context

if TYPE_CHECKING:
    from nanobot.runtime_context import RuntimeContextProvider

_ERROR_HINT = (
    "\n\n[Consider this result in the context of the user's goal "
    "and decide whether and how to proceed.]"
)


def with_tool_error_hint(payload: str) -> str:
    """Append tool error guidance exactly once."""
    if payload.endswith(_ERROR_HINT):
        return payload
    return payload + _ERROR_HINT


def is_tool_error_result(result: Any) -> TypeGuard[ToolResult]:
    return isinstance(result, ToolResult) and result.is_error


class ToolRegistry:
    """
    Registry for agent tools.

    Allows dynamic registration and execution of tools.
    """

    disabled_names: frozenset[str] = frozenset()

    def __init__(self):
        self._tools: dict[str, Tool] = {}
        self._cached_definitions: list[dict[str, Any]] | None = None

    def register(self, tool: Tool) -> None:
        """Register a tool."""
        self._tools[tool.name] = tool
        self._cached_definitions = None

    def unregister(self, name: str) -> None:
        """Unregister a tool by name."""
        self._tools.pop(name, None)
        self._cached_definitions = None

    def excluding(self, disabled: frozenset[str]) -> ToolRegistry:
        return self.restricted(disabled=disabled)

    def restricted(
        self,
        *,
        allowed: frozenset[str] | None = None,
        disabled: frozenset[str] = frozenset(),
    ) -> ToolRegistry:
        if allowed is None and not (disabled - self.disabled_names):
            return self
        return _AllowedTools(self, disabled=disabled, allowed=allowed)

    def get(self, name: str) -> Tool | None:
        """Get a tool by name."""
        return self._tools.get(name)

    def get_runtime_context_providers(self) -> list[RuntimeContextProvider]:
        """Return tool-owned providers in stable tool-name order."""
        providers: list[RuntimeContextProvider] = []
        for name in sorted(self.tool_names):
            tool = self.get(name)
            provider = tool.runtime_context_provider() if tool is not None else None
            if provider is not None:
                providers.append(provider)
        return providers

    @staticmethod
    def _lookup_key(name: str) -> str:
        """Normalize names for suggestions only; never for execution."""
        return "".join(ch.lower() for ch in name if ch.isalnum())

    def _suggest_name(self, name: str) -> str | None:
        key = self._lookup_key(str(name or ""))
        if not key:
            return None
        matches = [
            registered
            for registered in self.tool_names
            if self._lookup_key(registered) == key
        ]
        if len(matches) == 1:
            return matches[0]
        return None

    def has(self, name: str) -> bool:
        """Check if a tool is registered."""
        return self.get(name) is not None

    @staticmethod
    def _schema_name(schema: dict[str, Any]) -> str:
        """Extract a normalized tool name from either OpenAI or flat schemas."""
        fn = schema.get("function")
        if isinstance(fn, dict):
            name = cast(dict[str, Any], fn).get("name")
            if isinstance(name, str):
                return name
        name = schema.get("name")
        return name if isinstance(name, str) else ""

    def get_definitions(self) -> list[dict[str, Any]]:
        """Get tool definitions with stable ordering for cache-friendly prompts.

        Built-in tools are sorted first as a stable prefix, then MCP tools are
        sorted and appended. The result is cached until the next
        register/unregister call.
        """
        if self._cached_definitions is None:
            definitions = [tool.to_schema() for tool in self._tools.values()]
            builtins: list[dict[str, Any]] = []
            mcp_tools: list[dict[str, Any]] = []
            for schema in definitions:
                name = self._schema_name(schema)
                if name.startswith("mcp_"):
                    mcp_tools.append(schema)
                else:
                    builtins.append(schema)

            builtins.sort(key=self._schema_name)
            mcp_tools.sort(key=self._schema_name)
            self._cached_definitions = builtins + mcp_tools

        return self._cached_definitions

    def prepare_call(
        self,
        name: str,
        params: Any,
    ) -> tuple[Tool | None, Any, str | None]:
        """Resolve and validate one tool call without changing argument values."""
        tool = self.get(name)
        if not tool:
            suggestion = self._suggest_name(str(name))
            hint = f" Did you mean '{suggestion}'? Tool names must match exactly." if suggestion else ""
            return None, params, (
                ToolResult.error(
                    f"Error: Tool '{name}' not found.{hint} Available: {', '.join(self.tool_names)}"
                )
            )
        ctx = current_request_context()
        # Keep the advertised tools stable across promotion. Only the check's
        # initial turn must return its findings through the scheduler.
        if ctx and ctx.metadata.get(BACKGROUND_CHECK_META) and name in {
            "message", "send_session_message", "cron", "local_trigger", "subagent",
        }:
            return tool, params, ToolResult.error(f"Error: {name} is unavailable during a background check")
        # Compatibility for external tools that still implement the legacy
        # setter protocol. Built-ins read the authoritative ContextVar
        # directly and never copy routing state.
        if isinstance(tool, ContextAware) and ctx is not None:
            tool.set_context(ctx)

        params = self._coerce_params(tool, params)
        if not isinstance(params, dict):
            return tool, params, (
                ToolResult.error(
                    f"Error: Tool '{name}' parameters must be a JSON object, got "
                    f"{type(params).__name__}. Use named parameters like "
                    'tool_name(param1="value1", param2="value2") matching the tool schema.'
                )
            )

        arguments = cast(dict[str, Any], params)
        errors = tool.validate_params(arguments)
        if errors:
            return tool, arguments, (
                ToolResult.error(f"Error: Invalid parameters for tool '{name}': " + "; ".join(errors))
            )
        return tool, arguments, None

    @classmethod
    def _coerce_argument_value(cls, value: Any) -> Any:
        if value is None:
            return {}
        if not isinstance(value, str):
            return value

        stripped = value.strip()
        if not stripped:
            return {}

        if not stripped.startswith(("{", "[")):
            return value

        try:
            parsed = json.loads(stripped)
        except Exception:
            return value

        return parsed

    @classmethod
    def _coerce_params(cls, tool: Tool, params: Any) -> Any:
        params = cls._coerce_argument_value(params)
        return cls._unwrap_arguments_payload(tool, params)

    @classmethod
    def _unwrap_arguments_payload(cls, tool: Tool, params: Any) -> Any:
        if not isinstance(params, dict):
            return params
        arguments_payload = cast(dict[str, Any], params)
        if set(arguments_payload) != {"arguments"}:
            return arguments_payload
        properties = (tool.parameters or {}).get("properties", {})
        if isinstance(properties, dict) and "arguments" in properties:
            return arguments_payload
        return cls._coerce_argument_value(arguments_payload.get("arguments"))

    async def execute(self, name: str, params: Any) -> Any:
        """Execute a tool by name with given parameters."""
        tool, params, error = self.prepare_call(name, params)
        if error:
            return ToolResult.error(with_tool_error_hint(str(error)))

        try:
            assert tool is not None  # guarded by prepare_call()
            result = await tool.execute(**params)
            if is_tool_error_result(result):
                return ToolResult.error(
                    with_tool_error_hint(str(result)),
                    error_code=result.error_code,
                )
            return result
        except Exception as e:
            return ToolResult.error(with_tool_error_hint(f"Error executing {name}: {str(e)}"))

    @property
    def tool_names(self) -> list[str]:
        """Get list of registered tool names."""
        return list(self._tools.keys())

    def __len__(self) -> int:
        return len(self._tools)

    def __contains__(self, name: str) -> bool:
        return self.has(name)


class _AllowedTools(ToolRegistry):
    """Session denials and positive allowlists filter the live registry without copying retired MCP wrappers."""

    def __init__(
        self,
        source: ToolRegistry,
        disabled: frozenset[str] = frozenset(),
        allowed: frozenset[str] | None = None,
    ) -> None:
        super().__init__()
        self._source = source
        self.disabled_names = source.disabled_names | disabled
        source_allowed = getattr(source, "_allowed_names", None)
        if source_allowed is not None and allowed is not None:
            self._allowed_names: frozenset[str] | None = source_allowed & allowed
        elif source_allowed is not None:
            self._allowed_names = source_allowed
        else:
            self._allowed_names = allowed
        self._snapshot: list[dict[str, Any]] | None = None

    def _permits(self, name: str) -> bool:
        if name in self.disabled_names:
            return False
        if self._allowed_names is not None and name not in self._allowed_names:
            return False
        return True

    def get(self, name: str) -> Tool | None:
        return self._source.get(name) if self._permits(name) else None

    @property
    def tool_names(self) -> list[str]:
        return [name for name in self._source.tool_names if self._permits(name)]

    def __len__(self) -> int:
        return len(self.tool_names)

    def get_definitions(self) -> list[dict[str, Any]]:
        snapshot = self._source.get_definitions()
        if snapshot is not self._snapshot or self._cached_definitions is None:
            self._snapshot = snapshot
            self._cached_definitions = [s for s in snapshot if self._permits(self._schema_name(s))]
        return self._cached_definitions
