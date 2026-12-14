"""Tool calls use the server's schema, reject invalid arguments, and allow correction."""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from nanobot.agent.tools.base import Tool, tool_parameters
from nanobot.agent.tools.mcp import MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result


@tool_parameters({
    "type": "object",
    "properties": {"count": {"type": "integer"}},
    "required": ["count"],
})
class CountingTool(Tool):
    name = "counting"
    description = "Count without changing the supplied value."

    def __init__(self):
        self.calls = []

    async def execute(self, **kwargs):
        self.calls.append(kwargs)
        return "ok"


def make_mcp_registry(schema):
    session = SimpleNamespace(call_tool=AsyncMock(return_value=SimpleNamespace(content=[])))
    wrapper = MCPToolWrapper(session, "schema", SimpleNamespace(
        name="check", description="Check arguments", inputSchema=schema,
    ), server_info=MCPServerInfo("schema"))
    registry = ToolRegistry()
    registry.register(wrapper)
    return registry, wrapper, session


ADDRESS_SCHEMA = {
    "type": "object",
    "$defs": {
        "Address/model": {
            "type": "object",
            "properties": {"city": {"type": "string"}, "zip": {"type": "integer"}},
            "required": ["city", "zip"],
        },
    },
    "properties": {
        "addr": {"$ref": "#/$defs/Address~1model"},
        "count": {"anyOf": [{"type": "integer"}, {"type": "string"}]},
    },
    "required": ["addr"],
}


async def test_validation_refs_unions_nullable_discriminator_and_positional_arrays():
    # Model can correct type error and retry
    tool = CountingTool()
    registry = ToolRegistry()
    registry.register(tool)
    arguments = {"count": "123"}
    result = await registry.execute(tool.name, arguments)
    assert is_tool_error_result(result)
    assert "count: '123' is not of type 'integer'" in result
    assert arguments == {"count": "123"}
    assert tool.calls == []
    assert await registry.execute(tool.name, {"count": 123}) == "ok"
    assert tool.calls == [{"count": 123}]

    # MCP $ref and union errors reach model without calling server
    error_cases = [
        ({"addr": {"zip": "98101"}}, ["addr:", "city", "addr.zip:", "integer"]),
        ({"addr": "Seattle"}, ["addr:", "object"]),
        ({"addr": '{"city":"Seattle","zip":98101}'}, ["addr:", "object"]),
        ({"addr": {"city": "Seattle", "zip": 98101}, "count": {}}, ["count:", "integer", "string"]),
    ]
    for bad_args, expected in error_cases:
        reg, wrapper, session = make_mcp_registry(deepcopy(ADDRESS_SCHEMA))
        res = await reg.execute(wrapper.name, bad_args)
        assert is_tool_error_result(res), bad_args
        for text in expected:
            assert text in res
        session.call_tool.assert_not_awaited()

    # Valid $ref and union arguments accepted
    for count in (3, "three"):
        reg, wrapper, _ = make_mcp_registry(deepcopy(ADDRESS_SCHEMA))
        valid_args = {"addr": {"city": "Seattle", "zip": 98101}, "count": count}
        _, prepared, error = reg.prepare_call(wrapper.name, valid_args)
        assert error is None and prepared == valid_args

    # Nullable model validates original schema without mutation
    nullable_schema = deepcopy(ADDRESS_SCHEMA)
    nullable_schema["properties"]["addr"] = {
        "anyOf": [{"$ref": "#/$defs/Address~1model"}, {"type": "null"}],
        "default": None,
    }
    original = deepcopy(nullable_schema)
    reg, wrapper, _ = make_mcp_registry(nullable_schema)
    assert wrapper.parameters["properties"]["addr"]["nullable"] is True
    assert reg.prepare_call(wrapper.name, {"addr": None})[2] is None
    assert nullable_schema == original

    # Notion-style oneOf/const discriminator accepts valid branch and rejects invalid type
    parent_schema = {
        "type": "object",
        "properties": {"parent": {"$ref": "#/$defs/parent"}},
        "$defs": {"parent": {"oneOf": [
            {"type": "object", "properties": {"type": {"const": "page_id"}, "page_id": {"type": "string"}}, "required": ["type", "page_id"]},
            {"type": "object", "properties": {"type": {"const": "database_id"}, "database_id": {"type": "string"}}, "required": ["type", "database_id"]},
            {"type": "object", "properties": {"type": {"const": "workspace"}}, "required": ["type"]},
        ]}},
    }
    for parent in (
        {"type": "page_id", "page_id": "synthetic-page"},
        {"type": "database_id", "database_id": "synthetic-database"},
        {"type": "workspace"},
    ):
        reg, wrapper, _ = make_mcp_registry(deepcopy(parent_schema))
        assert reg.prepare_call(wrapper.name, {"parent": parent})[2] is None
        err = reg.prepare_call(wrapper.name, {"parent": {**parent, "type": "invalid"}})[2]
        assert is_tool_error_result(err) and "parent.type:" in err

    # Positional array schemas (draft-07 items vs 2020-12 prefixItems) validate without casting
    for dialect, array_schema in (
        (
            "http://json-schema.org/draft-07/schema#",
            {"type": "array", "items": [{"type": "string"}, {"type": "integer"}], "additionalItems": False},
        ),
        (
            "https://json-schema.org/draft/2020-12/schema",
            {"type": "array", "prefixItems": [{"type": "string"}, {"type": "integer"}], "items": False},
        ),
    ):
        reg, wrapper, _ = make_mcp_registry({"$schema": dialect, "type": "object", "properties": {"pair": array_schema}})
        assert reg.prepare_call(wrapper.name, {"pair": ["a", 1]})[2] is None
        err = reg.prepare_call(wrapper.name, {"pair": ["a", "1"]})[2]
        assert is_tool_error_result(err) and "pair[1]: '1' is not of type 'integer'" in err
        assert is_tool_error_result(reg.prepare_call(wrapper.name, {"pair": ["a", 1, 2]})[2])


async def test_malformed_external_ref_and_invalid_dialect_schemas_rejected(monkeypatch):
    # Malformed server schema returns tool error
    reg, wrapper, _ = make_mcp_registry({"type": "object", "properties": {"pair": {"type": "array", "items": []}}})
    error = reg.prepare_call(wrapper.name, {"pair": [1]})[2]
    assert is_tool_error_result(error) and "Invalid tool schema" in error

    # External references never perform I/O
    for reference in ("https://example.invalid/schema", "file:///private/schema.json"):
        with monkeypatch.context() as mp:
            retrieve = Mock(side_effect=AssertionError("Schema validation must not perform I/O"))
            mp.setattr("urllib.request.urlopen", retrieve)
            reg, wrapper, _ = make_mcp_registry({"type": "object", "properties": {"value": {"$ref": reference}}})
            err = reg.prepare_call(wrapper.name, {"value": 1})[2]
            assert is_tool_error_result(err) and "resolve" in err.lower()
            retrieve.assert_not_called()

    # Invalid declared dialect returns error without calling server
    for dialect in ("https://example.invalid/unsupported-dialect", {}, [], None):
        reg, wrapper, session = make_mcp_registry({"$schema": dialect, "type": "object", "properties": {}})
        result = await reg.execute(wrapper.name, {})
        assert is_tool_error_result(result)
        assert "Invalid tool schema" in result
        assert ("Unsupported JSON Schema dialect" if isinstance(dialect, str) else "$schema must be a string") in result
        session.call_tool.assert_not_awaited()


async def test_decimal_multiple_of_and_unicode_string_patterns():
    # Exact decimal multipleOf without binary floating-point tolerance
    for amount, valid in ((4.02, True), (4.021, False), (-4.02, True), (0.07000000000000002, False)):
        reg, wrapper, session = make_mcp_registry({
            "type": "object", "properties": {"amount": {"type": "number", "multipleOf": 0.01}},
        })
        arguments = {"amount": amount}
        result = await reg.execute(wrapper.name, arguments)
        assert is_tool_error_result(result) is not valid, amount
        assert arguments == {"amount": amount}
        assert session.call_tool.await_count == int(valid)
        if not valid:
            assert "amount:" in result and "multiple" in result

    # Unicode regex engine and invalid pattern rejection across dialects
    for dialect in (None, "http://json-schema.org/draft-07/schema#"):
        for expression, name, valid in (
            (r"^\p{L}+$", "北京", True),
            (r"^\p{L}+$", "123", False),
            ("[", "北京", False),
        ):
            schema: dict = {"type": "object", "properties": {"name": {"type": "string", "pattern": expression}}}
            if dialect is not None:
                schema["$schema"] = dialect
            reg, wrapper, session = make_mcp_registry(schema)
            result = await reg.execute(wrapper.name, {"name": name})
            assert is_tool_error_result(result) is not valid, f"{dialect}/{expression}/{name}"
            assert session.call_tool.await_count == int(valid)
            if not valid:
                assert ("Invalid tool schema" if expression == "[" else "name:") in result
