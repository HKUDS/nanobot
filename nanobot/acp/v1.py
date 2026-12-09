"""ACP v1 wire requests, streamed updates and end-of-turn responses."""

from typing import Any

from acp import PROTOCOL_VERSION, RequestError
from acp import schema as s
from acp.interfaces import Client

from nanobot import __version__
from nanobot.acp.agent import NanobotAgent, ToolUpdate, prompt_text


class V1Agent:
    def __init__(self, agent: NanobotAgent) -> None:
        self.agent = agent
        self.initialized = False

    def on_connect(self, conn: Client) -> None:
        self.client = conn

    async def initialize(self, protocol_version: int, **_: Any) -> s.InitializeResponse:
        self.initialized = protocol_version >= PROTOCOL_VERSION
        return s.InitializeResponse(
            protocol_version=PROTOCOL_VERSION,
            agent_info=s.Implementation(name="nanobot", version=__version__),
            agent_capabilities=s.AgentCapabilities(
                mcp_capabilities=s.McpCapabilities(http=True, sse=True) if self.agent.allow_client_mcp else s.McpCapabilities(),
                session_capabilities=s.SessionCapabilities(close=s.SessionCloseCapabilities()),
            ),
        )

    async def new_session(self, cwd: str, mcp_servers: list[object] | None = None, **kwargs: Any) -> s.NewSessionResponse:
        if not self.initialized:
            raise RequestError.invalid_request({"reason": "Initialize the ACP connection first"})
        return s.NewSessionResponse(session_id=await self.agent.new_session(cwd, mcp_servers, **kwargs))

    async def resume_session(self, session_id: str, cwd: str, mcp_servers: list[object] | None = None,
                             **kwargs: Any) -> s.ResumeSessionResponse:
        await self.agent.resume_session(session_id, cwd, mcp_servers, **kwargs)
        return s.ResumeSessionResponse()

    async def close_session(self, session_id: str, **_: Any) -> s.CloseSessionResponse:
        await self.agent.close_session(session_id)
        return s.CloseSessionResponse()

    async def cancel(self, session_id: str, **_: Any) -> None:
        await self.agent.cancel(session_id)

    async def prompt(self, session_id: str, prompt: list[object], **_: Any) -> s.PromptResponse:
        message = prompt_text(prompt, s.TextContentBlock, s.ResourceContentBlock)
        reason = await self.agent.prompt(session_id, message, self._send)
        return s.PromptResponse(stop_reason=reason)

    async def _send(self, session_id: str, event: str | ToolUpdate) -> None:
        if isinstance(event, str):
            update = s.AgentMessageChunk(content=s.TextContentBlock(text=event))
        elif event.title is not None:
            update = s.ToolCallStart(tool_call_id=event.id, title=event.title, status=event.status)
        else:
            update = s.ToolCallProgress(tool_call_id=event.id, status=event.status)
        await self.client.session_update(session_id=session_id, update=update)
