"""Local ACP v1 adapter for nanobot's streaming SDK."""

import asyncio
from contextlib import aclosing
from pathlib import Path
from typing import Any, cast
from uuid import uuid4

from acp import PROTOCOL_VERSION, Agent, RequestError, run_agent
from acp.interfaces import Client
from acp.schema import (
    AgentCapabilities,
    AgentMessageChunk,
    CloseSessionResponse,
    Implementation,
    InitializeResponse,
    NewSessionResponse,
    PromptResponse,
    ResourceContentBlock,
    SessionCapabilities,
    SessionCloseCapabilities,
    TextContentBlock,
    ToolCallProgress,
    ToolCallStart,
)
from loguru import logger

from nanobot import __version__
from nanobot.nanobot import Nanobot
from nanobot.utils.cancellation import task_is_cancelling


class NanobotAgent:
    def __init__(self, bot: Nanobot) -> None:
        self.bot = bot
        self.sessions: dict[str, asyncio.Task[PromptResponse] | None] = {}
        self.initialized = False

    def on_connect(self, conn: Client) -> None:
        self.client = conn

    async def initialize(self, protocol_version: int, **_: Any) -> InitializeResponse:
        self.initialized = protocol_version >= PROTOCOL_VERSION
        return InitializeResponse(
            protocol_version=PROTOCOL_VERSION,
            agent_info=Implementation(name="nanobot", version=__version__),
            agent_capabilities=AgentCapabilities(
                session_capabilities=SessionCapabilities(close=SessionCloseCapabilities()),
            ),
        )

    async def new_session(self, cwd: str, mcp_servers: list[object] | None = None, **kwargs: Any) -> NewSessionResponse:
        if not self.initialized:
            raise RequestError.invalid_request({"reason": "Initialize the ACP connection first"})
        if mcp_servers:
            raise RequestError.invalid_params({"reason": "Configure MCP servers in nanobot, not the ACP client"})
        if any(kwargs.get(key) for key in ("additional_directories", "system_prompt", "config_options")):
            raise RequestError.invalid_params({"reason": "Unsupported session options"})
        path = Path(cwd)
        if not path.is_absolute() or path.resolve() != self.bot.runtime.workspace.resolve() or not path.is_dir():
            raise RequestError.invalid_params({
                "reason": "Open the nanobot workspace or start nanobot acp --workspace <project>",
            })
        session_id = uuid4().hex
        self.sessions[session_id] = None
        return NewSessionResponse(session_id=session_id)

    async def close_session(self, session_id: str, **_: Any) -> CloseSessionResponse:
        if turn := self.sessions.pop(session_id, None):
            if not turn.cancelling():
                turn.cancel()
            await asyncio.gather(turn, return_exceptions=True)
        return CloseSessionResponse()

    async def prompt(self, session_id: str, prompt: list[object], **_: Any) -> PromptResponse:
        if session_id not in self.sessions:
            raise RequestError.resource_not_found(session_id)
        if self.sessions[session_id] is not None:
            raise RequestError.invalid_request({"reason": "Wait for the current prompt to finish"})

        parts: list[str] = []
        for block in prompt:
            if isinstance(block, TextContentBlock):
                parts.append(block.text)
            elif isinstance(block, ResourceContentBlock):
                parts.append(f"{block.name}: {block.uri}")
            else:
                raise RequestError.invalid_params({"reason": "Expected text or resource links"})
        message = "\n".join(parts)
        if not message.strip():
            raise RequestError.invalid_params({"reason": "Prompt is empty"})

        turn = asyncio.create_task(self._turn(session_id, message))
        self.sessions[session_id] = turn
        try:
            return await turn
        except asyncio.CancelledError:
            if task_is_cancelling():
                raise
            return PromptResponse(stop_reason="cancelled")
        except RequestError:
            raise
        except Exception:
            logger.exception("ACP prompt failed")
            raise RequestError.internal_error({"reason": "nanobot could not complete the prompt; check stderr"}) from None
        finally:
            if session_id in self.sessions:
                self.sessions[session_id] = None

    async def cancel(self, session_id: str, **_: Any) -> None:
        if (turn := self.sessions.get(session_id)) and not turn.cancelling():
            turn.cancel()

    async def _turn(self, session_id: str, message: str) -> PromptResponse:
        async def send_text(text: str) -> None:
            await self.client.session_update(
                session_id=session_id, update=AgentMessageChunk(content=TextContentBlock(text=text)),
            )

        streamed = False
        run = await self.bot.run_streamed(
            message, session_key=f"acp:{session_id}", channel="acp", chat_id=session_id,
        )
        async with aclosing(run):
            async for event in run.stream_events():
                if event.type == "text.delta" and event.delta:
                    await send_text(event.delta)
                    streamed = True
                elif event.type == "text.completed" and event.resuming:
                    streamed = False
                elif event.type == "tool.started" and event.tool_call_id:
                    await self.client.session_update(session_id=session_id, update=ToolCallStart(
                        tool_call_id=event.tool_call_id, title=event.name or "Tool", status="in_progress",
                    ))
                elif event.type in ("tool.completed", "tool.failed") and event.tool_call_id:
                    await self.client.session_update(session_id=session_id, update=ToolCallProgress(
                        tool_call_id=event.tool_call_id,
                        status="completed" if event.type == "tool.completed" else "failed",
                    ))
                    streamed = False  # A later, non-streamed final answer still needs delivery.
            result = await run.wait()
        if result.error:
            raise RequestError.internal_error({"reason": result.failure_error_kind or "Model request failed"})
        if result.content and not streamed:
            await send_text(result.content)
        return PromptResponse(stop_reason="max_turn_requests" if result.stop_reason == "max_iterations" else "end_turn")


async def serve(bot: Nanobot) -> None:
    async with bot:
        # Implement only supported routes; inheriting the SDK Protocol would register its empty stubs too.
        await run_agent(cast(Agent, NanobotAgent(bot)))
