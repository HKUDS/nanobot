from dataclasses import replace

import pytest

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.config.schema import ToolsConfig


@pytest.mark.asyncio
async def test_inspection_uses_current_session_runtime_and_request(loop_factory):
    loop = loop_factory()
    runtime = replace(loop.llm_runtime(), model="session-model", model_preset="session", context_window_tokens=65_536)
    ctx = RequestContext("feishu", "current-chat", sender_id="current-sender", runtime=runtime)

    async def inspect(key=None):
        return await loop.tools.execute("learn_about_runtime", {"key": key} if key else {})

    with request_context(ctx):
        overview = await inspect()
        for key, value in [("model", "'session-model'"), ("model_preset", "'session'"), ("context_window_tokens", "65536")]:
            assert f"{key}: {value}" in overview
            assert await inspect(key) == f"{key}: {value}"
        assert await inspect("request.channel") == "request.channel: 'feishu'"
        assert await inspect("request.chat_id") == "request.chat_id: 'current-chat'"
        assert await inspect("request.sender_id") == "request.sender_id: 'current-sender'"
        assert "current-chat" not in overview and "current-sender" not in overview
        assert (await inspect("request.metadata")).is_error
    assert (await inspect("request.chat_id")).is_error
    assert "session-model" not in await inspect("model")


@pytest.mark.asyncio
async def test_dot_paths_are_confined_to_public_snapshot(loop_factory):
    tools_config = ToolsConfig()
    loop = loop_factory(tools_config=tools_config)
    tools_config.web.search.api_key = "do-not-expose"
    for key in ("web_config.search", "exec_config", "tool_names"):
        result = await loop.tools.execute("learn_about_runtime", {"key": key})
        assert not result.startswith("Error")
        assert "do-not-expose" not in result
    for key in ("web_config.search.api_key", "__class__", "provider", "scratchpad", "sessions", "subagents"):
        result = await loop.tools.execute("learn_about_runtime", {"key": key})
        assert result.is_error and "do-not-expose" not in result
