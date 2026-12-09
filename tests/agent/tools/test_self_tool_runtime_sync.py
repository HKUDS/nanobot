from unittest.mock import AsyncMock

import pytest

from nanobot.agent.tools.runtime_control import AgentRuntimeControl
from nanobot.agent.tools.self import MyTool
from nanobot.providers.base import LLMResponse, ToolCallRequest


@pytest.mark.asyncio
async def test_my_overrides_apply_to_next_child_without_an_intervening_main_turn(loop_factory) -> None:
    loop = loop_factory()
    tool = MyTool(runtime_control=AgentRuntimeControl(loop))
    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest("list", "list_dir", {"path": "."})]),
        LLMResponse(content="Partial findings from the child."),
    ])
    try:
        for key, value in [("max_iterations", 1), ("max_tool_result_chars", 8), ("provider_retry_mode", "persistent")]:
            result = await tool.execute(action="set", key=key, value=value)
            assert f"Set {key} =" in result

        await loop.subagents.run_inline("Inspect the directory", runtime=loop.llm_runtime())

        lookup, handoff = loop.provider.chat_stream_with_retry.await_args_list
        assert lookup.kwargs["tools"] and not handoff.kwargs["tools"]
        assert lookup.kwargs["retry_mode"] == handoff.kwargs["retry_mode"] == "persistent"
        status, = loop.subagents.statuses_for_session("cli:direct").values()
        assert status.stop_reason == "max_iterations"
        assert status.result == "Partial "
    finally:
        await loop.aclose()
