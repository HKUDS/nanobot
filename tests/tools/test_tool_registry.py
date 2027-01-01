from __future__ import annotations

import json
import sys
from typing import Any
from unittest.mock import AsyncMock, Mock

from nanobot.agent.tools.apply_patch import ApplyPatchTool
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import ContextAware, RequestContext, request_context
from nanobot.agent.tools.exec_session import ExecSessionTool, ListExecSessionsTool
from nanobot.agent.tools.filesystem import ReadFileTool, WriteFileTool
from nanobot.agent.tools.mcp import MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.search import FindFilesTool, GrepTool
from nanobot.agent.tools.shell import ExecTool
from nanobot.agent.tools.tool_search_index import ToolSearchIndex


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

    tool, params, error = registry.prepare_call("readFile", {"path": "foo.txt"})
    assert tool is None
    assert params == {"path": "foo.txt"}
    assert error is not None
    assert "Tool 'readFile' not found" in error
    assert "Did you mean 'read_file'?" in error
    assert "must match exactly" in error

    expected = {
        "readFile": "read_file",
        "read-file": "read_file",
        "READ_FILE": "read_file",
        "read file": "read_file",
        "readfile": "read_file",
    }
    assert {name: registry._suggest_name(name) for name in expected} == expected

    multi = _registry_with_names(["read_file", "write_file"])
    for name in ("", "foo", "read", "file", "readfil", "read_file_tool"):
        assert multi._suggest_name(name) is None
    ambiguous = _registry_with_names(["read_file", "readFile"])
    assert ambiguous._suggest_name("readfile") is None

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

    tool, params, error = registry.prepare_call("read_file", '{"path":"foo.txt"}')
    assert tool is not None and params == {"path": "foo.txt"} and error is None

    tool, params, error = registry.prepare_call("read_file", '{path:"foo.txt"}')
    assert tool is not None and params == '{path:"foo.txt"}' and error is not None
    assert "parameters must be a JSON object" in error

    for tool_name, raw_arg in (("web_fetch", "https://example.com"), ("message", "true")):
        tool, params, error = registry.prepare_call(tool_name, raw_arg)
        assert tool is not None and params == raw_arg and error is not None
        assert "parameters must be a JSON object" in error

    tool, params, error = registry.prepare_call("read_file", {"arguments": '{"path":"foo.txt"}'})
    assert tool is not None and params == {"path": "foo.txt"} and error is None

    tool, params, error = registry.prepare_call("list_exec_sessions", None)
    assert tool is not None and params == {} and error is None
    tool, params, error = registry.prepare_call("list_exec_sessions", "null")
    assert tool is not None and params == "null" and error is not None
    assert "parameters must be a JSON object" in error


def test_prepare_call_schema_validation_unions_and_immutability() -> None:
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
    (tmp_path / "sample.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
    registry = ToolRegistry()
    registry.register(ReadFileTool(workspace=tmp_path, allowed_dir=tmp_path, restrict_to_workspace=True))
    res = await registry.execute("read_file", {"path": "sample.txt", "line_limit": 1})
    assert "Invalid parameters" in res
    assert "Additional properties are not allowed ('line_limit' was unexpected)" in res
    assert "one" not in res

    exec_output = "Error: generated report successfully\n\nExit code: 0"
    exec_tool = _FakeTool("exec")
    exec_tool.execute = AsyncMock(return_value=exec_output)
    registry.register(exec_tool)
    assert await registry.execute("exec", {}) == exec_output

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


class _ContextTool(Tool):
    name = "legacy_context"
    description = "External-style tool using the legacy context setter."
    parameters = {"type": "object", "properties": {}}

    def __init__(self):
        self.last_ctx = None

    def set_context(self, ctx: RequestContext) -> None:
        self.last_ctx = ctx

    async def execute(self, **kwargs):
        return self.last_ctx


async def test_registry_injects_request_context_into_legacy_tool() -> None:
    tool = _ContextTool()
    assert isinstance(tool, ContextAware)
    registry = ToolRegistry()
    registry.register(tool)
    ctx = RequestContext(channel="test", chat_id="123", session_key="test:123")

    with request_context(ctx):
        result = await registry.execute(tool.name, {})

    assert result is ctx
    assert tool.last_ctx is ctx


def test_coding_tool_descriptions_steer_editing_priority() -> None:
    apply_patch = ApplyPatchTool().description.lower()
    write_file = WriteFileTool().description.lower()

    assert "default tool for code edits" in apply_patch
    assert "multi-file" in apply_patch
    assert "without writing files" in ApplyPatchTool().parameters["properties"]["dry_run"]["description"]

    assert "replace an entire file" in write_file
    assert "prefer apply_patch" in write_file


def test_coding_tool_descriptions_steer_discovery() -> None:
    read_file = ReadFileTool().description.lower()
    find_files = FindFilesTool().description.lower()
    grep = GrepTool().description.lower()

    assert "text, images, pdfs, and office documents" in read_file
    assert "line-numbered" in read_file
    assert "targeted ranges" in read_file
    assert len(read_file) < 160

    assert "workspace paths" in find_files
    assert "relative paths" in find_files
    assert len(find_files) < 140

    assert "pdf, docx, xlsx, and pptx" in grep
    assert "five context lines" in grep
    assert "source locators" in grep
    assert len(grep) < 150

    read_pages = ReadFileTool().parameters["properties"]["pages"]["description"].lower()
    grep_pages = GrepTool().parameters["properties"]["pages"]["description"].lower()
    assert "page number or range" in read_pages
    assert "page number or range" in grep_pages


def test_exec_tool_descriptions_are_concise() -> None:
    exec_description = ExecTool().description
    assert exec_description.startswith("Execute a shell command.")
    assert "timeout" in exec_description
    assert "max_runtime" in exec_description
    assert "mutually exclusive" in exec_description
    assert len(exec_description) < 160
    assert ExecSessionTool().description == "Manage a session returned by exec."
    assert ListExecSessionsTool().description == "List active exec sessions."

    exec_parameters = ExecTool().parameters["properties"]
    assert "default 1000" in exec_parameters["yield_time_ms"]["description"]
    assert "execution continues" in exec_parameters["yield_time_ms"]["description"]
    runtime_description = exec_parameters["max_runtime"]["description"].lower()
    assert "hard" in runtime_description
    assert "seconds" in runtime_description
    timeout_description = exec_parameters["timeout"]["description"].lower()
    assert "alias" in timeout_description
    assert "max_runtime" in timeout_description

    session_parameters = ExecSessionTool().parameters["properties"]
    assert set(session_parameters) == {
        "session_id",
        "input",
        "close_stdin",
        "terminate",
        "wait_for",
        "until_exit",
        "timeout_ms",
    }
    assert "within timeout_ms" in session_parameters["until_exit"]["description"]
    assert "wait_for" in session_parameters["timeout_ms"]["description"]
    assert "until_exit" in session_parameters["timeout_ms"]["description"]


def test_exec_shell_parameter_guidance_matches_platform() -> None:
    shell_parameter = ExecTool().parameters["properties"]["shell"]["description"].lower()
    if sys.platform == "win32":
        assert "omit for powershell" in shell_parameter
        assert "powershell" in shell_parameter
        assert "cmd" in shell_parameter
        assert "bash" not in shell_parameter
    else:
        assert "omit for bash" in shell_parameter
        assert "zsh" in shell_parameter
        assert "powershell" not in shell_parameter
        assert "cmd" not in shell_parameter


def _indexed_tool(
    name: str, description: str = "", *, server: str = "Catalog", **properties: object
) -> MCPToolWrapper:
    tool = Mock(spec=MCPToolWrapper)
    tool.name = name
    tool.server_info = MCPServerInfo(server)
    tool.description = description
    tool.parameters = {"type": "object", "properties": properties}
    return tool


def test_tool_search_index_ranking_and_schema_field_matching() -> None:
    named = _indexed_tool("listHTTPHeaders")
    described = _indexed_tool("mcp_docs_lookup", "HTTP headers reference")
    index = ToolSearchIndex([described, _indexed_tool("mcp_git_clone"), named])
    assert index.search("mcp HTTP headers") == [named.name, described.name]
    assert index.search("unknown") == []

    snake = _indexed_tool("repo_find_issues")
    camel = _indexed_tool("repo_findIssues")
    exact_index = ToolSearchIndex([camel, snake])
    assert exact_index.search(snake.name, limit=1) == [snake.name]
    assert exact_index.search(camel.name, limit=0) == []

    address = {"type": "object", "properties": {
        "postalCode": {"type": "string", "description": "Recipient zipcode"},
    }}
    nested_tool = _indexed_tool("mcp_reports_run", filters={"type": "array", "items": address})
    nested_index = ToolSearchIndex([nested_tool, _indexed_tool("mcp_reports_list")])
    assert nested_index.search("postal code") == [nested_tool.name]
    assert nested_index.search("zipcode") == [nested_tool.name]

    cond_tool = _indexed_tool("mcp_shop_quote", mode={"enum": ["delivery", "pickup"]})
    cond_tool.parameters.update({
        "if": {"properties": {"mode": {"const": "delivery", "description": "Fulfillment method"}}},
        "then": {"properties": {"postalCode": {"description": "Recipient zipcode"}}},
        "else": {"properties": {"lockerId": {"type": "string"}}},
    })
    cond_index = ToolSearchIndex([cond_tool])
    for query in ("mode", "postalCode", "zipcode", "lockerId", "fulfillment"):
        assert cond_index.search(query) == [cond_tool.name], query
    assert cond_index.search("pickup") == []

    tools = [_indexed_tool(f"mcp_docs_{verb}") for verb in ("add", "get", "list", "put", "read")]
    ledger = _indexed_tool("mcp_bank_lookup", "Retrieve the ledger")
    expected = [ledger.name, "mcp_docs_add", "mcp_docs_get"]
    for catalog in ([*tools, ledger], [ledger, *reversed(tools)]):
        assert ToolSearchIndex(catalog).search("docs ledger", limit=3) == expected

    checks = _indexed_tool("lookup_inspection", "Read the customs clearance date for a parcel")
    near = _indexed_tool("parcel_customs", "Read the parcel tariff category")
    date = _indexed_tool("date_lookup", "Look up a calendar entry")
    assert ToolSearchIndex([near, date, checks]).search("parcel customs clearance date")[0] == checks.name

    weather = _indexed_tool("mcp_office_barometer", "查询指定城市的天气预报", server="Weather Station")
    send = _indexed_tool("mcp_office_send", "给联系人发送一条消息")
    issues = _indexed_tool("mcp_office_issues", "列出GitHub仓库里的议题")
    calendar = _indexed_tool("mcp_office_calendar", "カレンダーの予定を検索する")
    office = ToolSearchIndex([calendar, weather, send, issues])
    for query in ("weather station", "天气预报", "天气 预报"):
        assert office.search(query) == [weather.name], query
    assert office.search("发送消息") == [send.name]
    assert office.search("GitHub") == [issues.name]
    assert office.search("カレンダー") == [calendar.name]
