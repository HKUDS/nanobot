import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from acp import RequestError
from acp.schema import ImageContentBlock, ResourceContentBlock, TextContentBlock

from nanobot.acp.agent import NanobotAgent
from nanobot.acp.v1 import V1Agent
from nanobot.sdk.types import RunResult, StreamEvent


async def test_session_admission_and_prompt_validation(tmp_path):
    bot = SimpleNamespace(runtime=SimpleNamespace(workspace=tmp_path), run_streamed=AsyncMock())
    agent = V1Agent(NanobotAgent(bot))
    with pytest.raises(RequestError, match="Invalid request"):
        await agent.new_session(str(tmp_path))
    await agent.initialize(1)
    for cwd, servers in [(str(tmp_path.parent), []), (".", []), (str(tmp_path), [object()])]:
        with pytest.raises(RequestError, match="Invalid params"):
            await agent.new_session(cwd, servers)

    session = (await agent.new_session(str(tmp_path))).session_id
    with pytest.raises(RequestError, match="Invalid params"):
        await agent.prompt(session, [ImageContentBlock(data="", mime_type="image/png")])
    await agent.close_session(session)
    with pytest.raises(RequestError, match="Resource not found"):
        await agent.prompt(session, [TextContentBlock(text="hello")])
    bot.run_streamed.assert_not_awaited()


async def test_tool_progress_and_nonstreamed_final_answer(tmp_path):
    async def events():
        yield StreamEvent(type="text.delta", delta="Checking")
        yield StreamEvent(type="tool.started", tool_call_id="1", name="list_dir")
        yield StreamEvent(type="tool.completed", tool_call_id="1")

    run = SimpleNamespace(stream_events=events, wait=AsyncMock(return_value=RunResult("Done")), aclose=AsyncMock())
    bot = SimpleNamespace(runtime=SimpleNamespace(workspace=tmp_path), run_streamed=AsyncMock(return_value=run))
    agent = V1Agent(NanobotAgent(bot))
    client = AsyncMock()
    agent.on_connect(client)
    await agent.initialize(1)
    session = (await agent.new_session(str(tmp_path))).session_id
    reply = await agent.prompt(session, [TextContentBlock(text="Look at"), ResourceContentBlock(name="a", uri="file:///a")])
    assert reply.stop_reason == "end_turn"
    assert bot.run_streamed.await_args.args == ("Look at\na: file:///a",)
    start, tool, progress, end = [call.kwargs["update"] for call in client.session_update.await_args_list]
    assert (start.content.text, end.content.text) == ("Checking", "Done")
    assert (tool.tool_call_id, tool.title, progress.tool_call_id, progress.status) == ("1", "list_dir", "1", "completed")
    run.aclose.assert_awaited_once()


async def test_close_cancels_busy_session_without_reopening_it(tmp_path):
    entered = asyncio.Event()

    async def blocking_run(*_args, **_kwargs):
        entered.set()
        await asyncio.Future()

    agent = V1Agent(NanobotAgent(SimpleNamespace(runtime=SimpleNamespace(workspace=tmp_path), run_streamed=blocking_run)))
    await agent.initialize(1)
    session = (await agent.new_session(str(tmp_path))).session_id
    prompt = [TextContentBlock(text="hello")]
    async with asyncio.timeout(5):
        turn = asyncio.create_task(agent.prompt(session, prompt))
        await entered.wait()
        with pytest.raises(RequestError, match="Invalid request"):
            await agent.prompt(session, prompt)
        await agent.close_session(session)
        assert (await turn).stop_reason == "cancelled"
        with pytest.raises(RequestError, match="Resource not found"):
            await agent.prompt(session, prompt)
