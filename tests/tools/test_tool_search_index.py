from unittest.mock import Mock

from nanobot.agent.tools.mcp import MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.tool_search_index import ToolSearchIndex


def _tool(name: str, description: str = "", *, server: str = "Catalog", **properties: object) -> MCPToolWrapper:
    tool = Mock(spec=MCPToolWrapper)
    tool.name = name
    tool.server_info = MCPServerInfo(server)
    tool.description = description
    tool.parameters = {"type": "object", "properties": properties}
    return tool


def test_name_match_outranks_description_without_filling_from_mcp_prefix() -> None:
    named = _tool("listHTTPHeaders")
    described = _tool("mcp_docs_lookup", "HTTP headers reference")
    index = ToolSearchIndex([described, _tool("mcp_git_clone"), named])

    assert index.search("mcp HTTP headers") == [named.name, described.name]
    assert index.search("unknown") == []


def test_exact_registered_name_wins_over_equivalent_tokens() -> None:
    snake = _tool("repo_find_issues")
    camel = _tool("repo_findIssues")
    index = ToolSearchIndex([camel, snake])

    assert index.search(snake.name, limit=1) == [snake.name]
    assert index.search(camel.name, limit=0) == []


def test_nested_parameter_names_and_descriptions_are_searchable() -> None:
    address = {"type": "object", "properties": {
        "postalCode": {"type": "string", "description": "Recipient zipcode"},
    }}
    tool = _tool("mcp_reports_run", filters={"type": "array", "items": address})
    index = ToolSearchIndex([tool, _tool("mcp_reports_list")])

    assert index.search("postal code") == [tool.name]
    assert index.search("zipcode") == [tool.name]


def test_search_finds_fields_in_the_condition_and_both_branches() -> None:
    tool = _tool("mcp_shop_quote", mode={"enum": ["delivery", "pickup"]})
    tool.parameters.update({
        "if": {"properties": {"mode": {"const": "delivery", "description": "Fulfillment method"}}},
        "then": {"properties": {"postalCode": {"description": "Recipient zipcode"}}},
        "else": {"properties": {"lockerId": {"type": "string"}}},
    })
    index = ToolSearchIndex([tool])

    for query in ("mode", "postalCode", "zipcode", "lockerId", "fulfillment"):
        assert index.search(query) == [tool.name], query
    assert index.search("pickup") == []


def test_rare_term_outweighs_common_server_name_and_ties_are_stable() -> None:
    tools = [_tool(f"mcp_docs_{verb}") for verb in ("add", "get", "list", "put", "read")]
    ledger = _tool("mcp_bank_lookup", "Retrieve the ledger")
    expected = [ledger.name, "mcp_docs_add", "mcp_docs_get"]

    for catalog in ([*tools, ledger], [ledger, *reversed(tools)]):
        assert ToolSearchIndex(catalog).search("docs ledger", limit=3) == expected


def test_descriptive_phrase_can_beat_a_single_name_match() -> None:
    checks = _tool("lookup_inspection", "Read the customs clearance date for a parcel")
    near = _tool("parcel_customs", "Read the parcel tariff category")
    date = _tool("date_lookup", "Look up a calendar entry")
    index = ToolSearchIndex([near, date, checks])

    assert index.search("parcel customs clearance date")[0] == checks.name


def test_search_by_server_name_when_configured_alias_is_different() -> None:
    weather = _tool("mcp_office_barometer", server="Weather Station")
    index = ToolSearchIndex([_tool("mcp_office_calendar"), weather])

    assert index.search("weather station") == [weather.name]
