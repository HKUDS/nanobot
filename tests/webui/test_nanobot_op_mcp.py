import asyncio
import json
from dataclasses import replace

import pytest

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.tool_search import mcp_server_directory, tool_view
from nanobot.bus.queue import MessageBus
from nanobot.runtime_context import resolve_runtime_context
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import REQUEST_ORIGIN_METADATA_KEY
from nanobot.webui.mcp import create_nanobot_op_server, register_nanobot_op_tools
from nanobot.webui.metadata import WEBUI_SESSION_TOOLS_METADATA_KEY
from nanobot.webui.sidebar_state import write_webui_sidebar_preferences

_RENAME = "mcp_nanobot_op_rename_session"


@pytest.fixture
async def gateway(tmp_path):
    sessions = SessionManager(tmp_path)
    registry = ToolRegistry()
    try:
        register_nanobot_op_tools(registry, sessions, MessageBus())
        yield registry, sessions
    finally:
        await sessions.state.aclose()


async def saved_chat(sessions, chat_id):
    turn = "turn-" + chat_id
    draft = await sessions.state.get(f"websocket:{chat_id}")
    draft.metadata.update({"webui": True, REQUEST_ORIGIN_METADATA_KEY: {"turn_id": turn}})
    draft.add_message("user", "Plan a walk")
    await sessions.state.prepare_input(draft)
    return RequestContext(
        "websocket", chat_id, session_key=draft.key, session_generation=draft.generation,
        turn_id=turn, metadata={"webui": True, WEBUI_SESSION_TOOLS_METADATA_KEY: [chat_id, draft.key]},
    )


async def test_mcp_discovery_and_concurrent_dispatch_use_each_originating_chat(gateway):
    registry, sessions = gateway
    first, second = [await saved_chat(sessions, chat) for chat in ("park", "forest")]

    async def rename(ctx, title):
        view = tool_view(registry)
        with request_context(ctx):
            assert mcp_server_directory(view) == (
                MCPServerInfo("nanobot_op", description=(
                    "Start independent saved WebUI chats, rename the current chat, or archive a named idle chat in its project."
                )),
            )
            hint, = await resolve_runtime_context(view.get_runtime_context_providers(), ctx)
            assert _RENAME in hint.content
            search_reply = json.loads(await view.execute("tool_search", {"query": "rename"}))
            assert "server_instructions" not in search_reply
            found, = search_reply["tools"]
            assert found["name"] == _RENAME
            assert set(found["parameters"]["properties"]) == {"title"}
            assert await view.execute("call_tool", {"name": found["name"], "arguments": {"title": title}}) == "Title updated."

    await asyncio.gather(rename(first, "Park birds"), rename(second, "👩‍💻 Forest trails"))
    assert (await sessions.state.read_header(first.session_key)).metadata["title"] == "Park birds"
    assert (await sessions.state.read_header(second.session_key)).metadata["title"] == "👩‍💻 Forest trails"


async def test_registered_schema_matches_mcp_server_definition(gateway):
    from mcp.shared.memory import create_connected_server_and_client_session

    registry, sessions = gateway
    server = create_nanobot_op_server(sessions, MessageBus())
    async with create_connected_server_and_client_session(server) as client:
        tools = (await client.list_tools()).tools
    assert {tool.name for tool in tools} == {"rename_session", "start_session", "archive_session"}
    assert set(next(t for t in tools if t.name == "start_session").inputSchema["properties"]) == {"title", "task"}
    for tool in tools:
        registered = registry.get(f"mcp_{server.name}_{tool.name}")
        assert registered is not None
        assert tool.description == registered.description
        assert tool.inputSchema == registered.parameters


async def test_sidebar_override_and_disabled_discovery_suppress_title_hint(gateway):
    registry, sessions = gateway
    ctx = await saved_chat(sessions, "pinned")
    disabled_view = tool_view(registry, disabled=frozenset({"tool_search"}))
    with request_context(ctx):
        assert await resolve_runtime_context(disabled_view.get_runtime_context_providers(), ctx) == []

    write_webui_sidebar_preferences({"title_overrides": {ctx.session_key: "Pinned name"}})
    view = tool_view(registry)
    with request_context(ctx):
        assert await resolve_runtime_context(view.get_runtime_context_providers(), ctx) == []
        await view.execute("tool_search", {"query": _RENAME})
        assert await view.execute("call_tool", {"name": _RENAME, "arguments": {"title": "New name"}}) == "Title unchanged."
    assert "title" not in (await sessions.state.read_header(ctx.session_key)).metadata


async def test_ineligible_context_cannot_discover_or_invoke_a_previously_found_operation(gateway):
    registry, sessions = gateway
    ctx = await saved_chat(sessions, "work")
    view = tool_view(registry)
    with request_context(ctx):
        await view.execute("tool_search", {"query": _RENAME})
        injected = await view.execute("call_tool", {"name": _RENAME, "arguments": {"title": "Other", "chat_id": "other"}})
        assert is_tool_error_result(injected)
        multiline = await view.execute("call_tool", {"name": _RENAME, "arguments": {"title": "Line1\nLine2"}})
        assert is_tool_error_result(multiline)
    # A routed turn can have the same display destination without owning the chat.
    for other in (replace(ctx, metadata={"webui": True}), replace(ctx, session_key="telegram:other")):
        with request_context(other):
            assert not mcp_server_directory(view)
            assert not view.has("call_tool")
            assert is_tool_error_result(await registry.execute(_RENAME, {"title": "Wrong chat"}))
    assert "title" not in (await sessions.state.read_header(ctx.session_key)).metadata


async def test_workbench_tools_only_accept_requests_from_the_saved_origin(gateway):
    registry, sessions = gateway
    parent = await saved_chat(sessions, "origin")
    start = "mcp_nanobot_op_start_session"
    archive = "mcp_nanobot_op_archive_session"
    view = tool_view(registry)
    with request_context(parent):
        await view.execute("tool_search", {"query": start})
        await view.execute("tool_search", {"query": archive})
        for tool, args in [(start, {"title": "parallel", "task": "describe this project"}),
                           (archive, {"handle": "@abcd"})]:
            assert is_tool_error_result(await view.execute("call_tool", {
                "name": tool, "arguments": {**args, "session_key": "websocket:other"},
            }))
            with request_context(replace(parent, persist_session=False)):
                assert is_tool_error_result(await registry.execute(tool, args))
