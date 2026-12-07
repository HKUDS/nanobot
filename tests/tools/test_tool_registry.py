from __future__ import annotations

import json
from typing import Any
from unittest.mock import AsyncMock

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.filesystem import ReadFileTool
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result


class _FakeTool(Tool):
    def __init__(self, name: str, schema: dict[str, Any] | None = None):
        self._name = name
        self._schema = schema

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return f"{self._name} tool"

    @property
    def parameters(self) -> dict[str, Any]:
        return self._schema or {"type": "object", "properties": {}}

    async def execute(self, **kwargs: Any) -> Any:
        return kwargs


def _tool_names(definitions: list[dict[str, Any]]) -> list[str]:
    return [definition.get("function", {}).get("name", "") for definition in definitions]


def _registry_with_names(names: list[str]) -> ToolRegistry:
    registry = ToolRegistry()
    for name in names:
        registry.register(_FakeTool(name))
    return registry


def test_definitions_ordering_and_cache_invalidation() -> None:
    # 1. Builtins ordered before MCP tools alphabetically within each group
    registry = ToolRegistry()
    registry.register(_FakeTool("mcp_git_status"))
    registry.register(_FakeTool("write_file"))
    registry.register(_FakeTool("mcp_fs_list"))
    registry.register(_FakeTool("read_file"))
    assert _tool_names(registry.get_definitions()) == [
        "read_file",
        "write_file",
        "mcp_fs_list",
        "mcp_git_status",
    ]

    # 2. Caching and invalidation on register / unregister
    cache_reg = ToolRegistry()
    cache_reg.register(_FakeTool("read_file"))
    first = cache_reg.get_definitions()
    assert cache_reg._cached_definitions is not None
    assert first == cache_reg.get_definitions()

    cache_reg.register(_FakeTool("write_file"))
    after_register = cache_reg.get_definitions()
    assert first is not after_register
    assert len(after_register) == 2

    cache_reg.unregister("write_file")
    after_unregister = cache_reg.get_definitions()
    assert after_register is not after_unregister
    assert len(after_unregister) == 1


def test_suggest_name_and_near_miss_rejection() -> None:
    registry = _registry_with_names(["read_file"])

    # 1. prepare_call rejects near-miss tool name with suggestion
    tool, params, error = registry.prepare_call("readFile", {"path": "foo.txt"})
    assert tool is None
    assert params == {"path": "foo.txt"}
    assert error is not None
    assert "Tool 'readFile' not found" in error
    assert "Did you mean 'read_file'?" in error
    assert "must match exactly" in error

    # 2. Canonical tool name variants map cleanly
    expected = {
        "readFile": "read_file",
        "read-file": "read_file",
        "READ_FILE": "read_file",
        "read file": "read_file",
        "readfile": "read_file",
    }
    assert {name: registry._suggest_name(name) for name in expected} == expected

    # 3. Low-confidence and non-unique matches are suppressed
    multi = _registry_with_names(["read_file", "write_file"])
    for name in ("", "foo", "read", "file", "readfil", "read_file_tool"):
        assert multi._suggest_name(name) is None
    ambiguous = _registry_with_names(["read_file", "readFile"])
    assert ambiguous._suggest_name("readfile") is None

    # 4. Suggestions stay current after register and unregister
    assert registry._suggest_name("readFile") == "read_file"
    registry.register(_FakeTool("readFile"))
    assert registry._suggest_name("read-file") is None
    registry.unregister("read_file")
    assert registry._suggest_name("read-file") == "readFile"


def test_prepare_call_argument_parsing_unwrapping_and_rejection() -> None:
    registry = ToolRegistry()
    registry.register(_FakeTool("read_file", {
        "type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"],
    }))
    registry.register(_FakeTool("web_fetch", {
        "type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"],
    }))
    registry.register(_FakeTool("message", {
        "type": "object", "properties": {"content": {"type": "string"}}, "required": ["content"],
    }))
    registry.register(_FakeTool("list_exec_sessions"))
    registry.register(_FakeTool("grep"))

    # 1. Non-object list params rejected with actionable hint (read_file & generic tool)
    tool, params, error = registry.prepare_call("read_file", ["foo.txt"])
    assert tool is not None and params == ["foo.txt"] and error is not None
    assert "must be a JSON object" in error
    assert 'tool_name(param1="value1", param2="value2")' in error
    assert "matching the tool schema" in error

    tool, params, error = registry.prepare_call("grep", ["TODO"])
    assert tool is not None and params == ["TODO"]
    assert error == (
        "Error: Tool 'grep' parameters must be a JSON object, got list. "
        'Use named parameters like tool_name(param1="value1", param2="value2") '
        "matching the tool schema."
    )

    # 2. Valid JSON string object parsed, malformed JSON string rejected
    tool, params, error = registry.prepare_call("read_file", '{"path":"foo.txt"}')
    assert tool is not None and params == {"path": "foo.txt"} and error is None

    tool, params, error = registry.prepare_call("read_file", '{path:"foo.txt"}')
    assert tool is not None and params == '{path:"foo.txt"}' and error is not None
    assert "parameters must be a JSON object" in error

    # 3. Scalar & unquoted scalar strings rejected even for single required param
    for tool_name, raw_arg in (("web_fetch", "https://example.com"), ("message", "true")):
        tool, params, error = registry.prepare_call(tool_name, raw_arg)
        assert tool is not None and params == raw_arg and error is not None
        assert "parameters must be a JSON object" in error

    # 4. Unwraps {"arguments": "..."} wrapper payload
    tool, params, error = registry.prepare_call("read_file", {"arguments": '{"path":"foo.txt"}'})
    assert tool is not None and params == {"path": "foo.txt"} and error is None

    # 5. None treated as empty object, while JSON string "null" is rejected
    tool, params, error = registry.prepare_call("list_exec_sessions", None)
    assert tool is not None and params == {} and error is None
    tool, params, error = registry.prepare_call("list_exec_sessions", "null")
    assert tool is not None and params == "null" and error is not None
    assert "parameters must be a JSON object" in error


def test_prepare_call_schema_validation_unions_and_immutability() -> None:
    # 1. Nested object oneOf rejects JSON string; string schema preserves JSON-like text
    registry = ToolRegistry()
    registry.register(_FakeTool(
        "read_note",
        {
            "type": "object",
            "properties": {
                "target": {
                    "oneOf": [
                        {
                            "type": "object",
                            "properties": {"type": {"type": "string"}, "path": {"type": "string"}},
                            "required": ["type", "path"],
                        },
                        {
                            "type": "object",
                            "properties": {"type": {"type": "string"}, "name": {"type": "string"}},
                            "required": ["type", "name"],
                        },
                    ],
                },
                "format": {"type": "string"},
            },
            "required": ["target", "format"],
        },
    ))
    registry.register(_FakeTool(
        "echo_text",
        {"type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"]},
    ))

    tool, params, error = registry.prepare_call(
        "read_note",
        {"target": '{"type":"path","path":"Projects/nanobot.md"}', "format": "content"},
    )
    assert tool is not None and error is not None
    assert "target:" in error and "is not of type 'object'" in error
    assert params == {"target": '{"type":"path","path":"Projects/nanobot.md"}', "format": "content"}

    tool, params, error = registry.prepare_call("echo_text", {"value": '{"type":"path"}'})
    assert tool is not None and error is None and params == {"value": '{"type":"path"}'}

    # 2. String values satisfy oneOf/anyOf unions that allow strings or unconstrained branches
    for union in ("oneOf", "anyOf"):
        for branches in (
            [{"type": "object"}, {"type": "string"}],
            [{"type": "string"}, {"type": "object"}],
            [{"type": "object"}, {}],
            [{"type": "object"}, True],
        ):
            reg = ToolRegistry()
            reg.register(_FakeTool("echo", {"type": "object", "properties": {"value": {union: branches}}}))
            original = {"value": '{"mode":"text"}'}
            _, params, error = reg.prepare_call("echo", original)
            assert error is None and params == original

    # 3. Object-only oneOf rejects JSON-encoded string and accepts object
    obj_reg = ToolRegistry()
    obj_reg.register(_FakeTool("echo", {
        "type": "object",
        "properties": {"value": {"oneOf": [
            {"type": "object", "properties": {"count": {"type": "string"}}},
            {"type": "object", "properties": {"count": {"type": "integer"}}},
        ]}},
    }))
    value = {"count": 12}
    for encoded in (True, False):
        arguments = {"value": json.dumps(value) if encoded else value}
        _, params, error = obj_reg.prepare_call("echo", arguments)
        assert params == arguments
        if encoded:
            assert is_tool_error_result(error)
            assert "value:" in error and "is not of type 'object'" in error
        else:
            assert error is None

    # 4. Schema validation across types/$defs never mutates arguments or tool definitions
    for schema, val, valid in [
        ({"type": "object"}, {"count": 12}, True),
        ({"type": "array"}, [{"count": 12}], True),
        ({"type": "object"}, '{"count":12}', False),
        ({"type": "array"}, '[{"count":12}]', False),
        ({"type": ["object", "null"]}, '{"count":12}', False),
        ({"type": ["object", "array"]}, "[1,2]", False),
        ({"anyOf": [{"type": "object"}, {"type": "array"}]}, "[1,2]", False),
        ({"type": ["string", "object"]}, '{"count":12}', True),
        ({"type": ["object", "string"]}, '{"count":12}', True),
        ({"type": "object"}, "{count:12}", False),
        ({"type": "object"}, "[1,2]", False),
        ({"type": "array"}, '{"count":12}', False),
        ({"$ref": "#/$defs/options"}, '{"count":12}', False),
    ]:
        reg = ToolRegistry()
        reg.register(_FakeTool("echo", {
            "type": "object",
            "properties": {"value": schema},
            "$defs": {"options": {"type": "object"}},
        }))
        original = {"value": val}
        schemas_before = json.dumps(reg.get_definitions())
        arguments_before = json.dumps(original)
        _, params, error = reg.prepare_call("echo", original)
        assert params == original
        assert json.dumps(original) == arguments_before
        assert json.dumps(reg.get_definitions()) == schemas_before
        if valid:
            assert error is None
        else:
            assert is_tool_error_result(error)
            assert "value:" in error and "is not of type" in error


async def test_registry_execute_validation_and_structured_error_results(tmp_path) -> None:
    # 1. Unknown parameters on builtin tool are rejected before execution
    (tmp_path / "sample.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
    registry = ToolRegistry()
    registry.register(ReadFileTool(workspace=tmp_path, allowed_dir=tmp_path, restrict_to_workspace=True))
    res = await registry.execute("read_file", {"path": "sample.txt", "line_limit": 1})
    assert "Invalid parameters" in res
    assert "Additional properties are not allowed ('line_limit' was unexpected)" in res
    assert "one" not in res

    # 2. Successful exec output starting with "Error:" is preserved verbatim
    exec_output = "Error: generated report successfully\n\nExit code: 0"
    exec_tool = _FakeTool("exec")
    exec_tool.execute = AsyncMock(return_value=exec_output)
    registry.register(exec_tool)
    assert await registry.execute("exec", {}) == exec_output

    # 3. Plain "Error:" string stays raw while ToolResult.error appends hint once and serializes cleanly
    error_hint = (
        "\n\n[Consider this result in the context of the user's goal "
        "and decide whether and how to proceed.]"
    )
    for already_hinted in (False, True):
        reg = ToolRegistry()
        raw_output = "Error: plain tool output, not a structured failure"
        raw_tool = _FakeTool("raw_output")
        raw_tool.execute = AsyncMock(return_value=raw_output)
        reg.register(raw_tool)
        assert await reg.execute("raw_output", {}) == raw_output

        error_content = "Error: real failure" + (error_hint if already_hinted else "")
        failing_tool = _FakeTool("failing_tool")
        failing_tool.execute = AsyncMock(
            return_value=ToolResult.error(error_content, error_code="sandbox_launcher_missing")
        )
        reg.register(failing_tool)
        error_result = await reg.execute("failing_tool", {})
        assert isinstance(error_result, ToolResult)
        assert error_result.is_error
        assert error_result.error_code == "sandbox_launcher_missing"
        assert error_result == "Error: real failure" + error_hint
        assert json.dumps({"content": error_result}) == json.dumps({"content": "Error: real failure" + error_hint})
