import asyncio
import json
from dataclasses import replace

import pytest

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.tool_search import mcp_server_directory, tool_view
from nanobot.bus.queue import MessageBus
from nanobot.runtime_context import resolve_runtime_context
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import REQUEST_ORIGIN_METADATA_KEY
from nanobot.webui.mcp import register_nanobot_op_tools
from nanobot.webui.metadata import WEBUI_SESSION_TOOLS_METADATA_KEY

_RENAME = "mcp_nanobot_op_rename_session"


@pytest.fixture
async def gateway(tmp_path):
    sessions = SessionManager(tmp_path)
    registry = ToolRegistry()
    try:
        await register_nanobot_op_tools(registry, sessions, MessageBus())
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
        turn_id=turn, metadata={"webui": True, WEBUI_SESSION_TOOLS_METADATA_KEY: True},
    )


async def test_mcp_discovery_and_concurrent_dispatch_use_each_originating_chat(gateway):
    registry, sessions = gateway
    first, second = [await saved_chat(sessions, chat) for chat in ("park", "forest")]

    async def rename(ctx, title):
        view = tool_view(registry)
        with request_context(ctx):
            assert [s.name for s in mcp_server_directory(view)] == ["nanobot_op"]
            hint, = await resolve_runtime_context(registry.get_runtime_context_providers(), ctx)
            assert _RENAME in hint.content
            found, = json.loads(await view.execute("tool_search", {"query": "rename"}))["tools"]
            assert found["name"] == _RENAME
            assert set(found["parameters"]["properties"]) == {"title"}
            assert await view.execute("call_tool", {"name": found["name"], "arguments": {"title": title}}) == "Title updated."

    await asyncio.gather(rename(first, "Park birds"), rename(second, "Forest trails"))
    assert (await sessions.state.read_header(first.session_key)).metadata["title"] == "Park birds"
    assert (await sessions.state.read_header(second.session_key)).metadata["title"] == "Forest trails"


async def test_ineligible_context_cannot_discover_or_invoke_a_previously_found_operation(gateway):
    registry, sessions = gateway
    ctx = await saved_chat(sessions, "work")
    view = tool_view(registry)
    with request_context(ctx):
        await view.execute("tool_search", {"query": _RENAME})
        injected = await view.execute("call_tool", {"name": _RENAME, "arguments": {"title": "Other", "chat_id": "other"}})
        assert is_tool_error_result(injected)
    # A routed turn can have the same display destination without owning the chat.
    with request_context(replace(ctx, metadata={"webui": True})):
        assert not mcp_server_directory(view)
        assert not view.has("call_tool")
        assert is_tool_error_result(await registry.execute(_RENAME, {"title": "Wrong chat"}))
    assert "title" not in (await sessions.state.read_header(ctx.session_key)).metadata
