"""ACP v2 session lifecycle over the shared nanobot agent and official SDK bindings."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, cast
from uuid import uuid4

from acp import RequestError
from acp import schema as v1
from acp.experimental import v2
from acp.experimental.v2 import schema as s
from acp.interfaces import Client
from loguru import logger
from pydantic import Field, TypeAdapter

from nanobot import __version__

if TYPE_CHECKING:
    from nanobot.acp.agent import NanobotAgent


class WirePrompt(s.PromptRequest):
    idempotency_key: str | None = Field(None, alias="idempotencyKey", min_length=1, max_length=255)


# Unlike alpha.7's lifecycle request parser, never silently drop a malformed MCP entry.
_MCP_LIST = TypeAdapter(list[Annotated[s.StdioMcpServer | s.HttpMcpServer, Field(discriminator="type")]])


@dataclass
class _Session:
    info: s.SessionInfo
    active: bool = True
    turn: asyncio.Task[None] | None = None
    generation: int = 0  # Cancel also withdraws prompts waiting for insertion.
    assistant_id: str = ""
    history: list[Any] = field(default_factory=list)
    keys: dict[str, str] = field(default_factory=dict)
    waiting_keys: dict[str, object] = field(default_factory=dict)
    changed: asyncio.Condition = field(default_factory=asyncio.Condition)
    setup: asyncio.Lock = field(default_factory=asyncio.Lock)


def _unknown(session_id: str) -> RequestError:
    return RequestError(-32002, "Session not found", {"sessionId": session_id})


class V2Agent:
    def __init__(self, agent: NanobotAgent) -> None:
        self.agent = agent
        self.notify: Callable[[str, dict[str, Any]], Awaitable[None]]
        self.sessions: dict[str, _Session] = {}

    def on_connect(self, conn: v2.AgentSideConnection) -> None:
        self.client = conn
        self.agent.on_connect(cast(Client, self))

    async def initialize(self, **_: Any) -> s.InitializeResponse:
        await self.agent.initialize(1)
        caps = s.SessionCapabilities()
        if self.agent.allow_client_mcp:
            caps.mcp = s.McpCapabilities(stdio=s.McpStdioCapabilities(), http=s.McpHttpCapabilities())
        return s.InitializeResponse(
            protocol_version=v2.PROTOCOL_VERSION, info=s.Implementation(name="nanobot", version=__version__),
            capabilities=s.AgentCapabilities(session=caps),
        )

    def validate_mcp(self, servers: Any) -> None:
        if servers is None:
            return
        for server in _MCP_LIST.validate_python(servers):
            if isinstance(server, s.StdioMcpServer) and not Path(server.command).is_absolute():
                raise RequestError.invalid_params({"reason": "An MCP stdio command must be absolute"})

    async def new_session(self, cwd: str, mcp_servers: list[object] | None = None,
                          additional_directories: list[str] | None = None, **_: Any) -> s.NewSessionResponse:
        new = await self.agent.new_session(cwd, mcp_servers=mcp_servers, additional_directories=additional_directories)
        self.sessions[new.session_id] = _Session(s.SessionInfo(cwd=cwd, session_id=new.session_id))
        return s.NewSessionResponse(session_id=new.session_id)

    async def list_sessions(self, cwd: str | None = None, cursor: str | None = None, **_: Any) -> s.ListSessionsResponse:
        if cursor is not None or (cwd is not None and not Path(cwd).is_absolute()):
            raise RequestError.invalid_params({"reason": "Expected an absolute cwd and no pagination cursor"})
        return s.ListSessionsResponse(sessions=[
            rec.info for rec in reversed(self.sessions.values()) if cwd is None or Path(cwd) == Path(rec.info.cwd)
        ])

    async def resume_session(self, session_id: str, cwd: str, mcp_servers: list[object] | None = None,
                             additional_directories: list[str] | None = None, replay_from: object = None,
                             **_: Any) -> s.ResumeSessionResponse:
        rec = self.sessions.get(session_id)
        if rec is None:
            raise _unknown(session_id)
        if replay_from is not None and not isinstance(replay_from, s.ReplayFromStartVariant):
            raise RequestError.invalid_params({"reason": "Only replayFrom start is supported"})
        async with rec.setup, rec.changed:
            await self.agent.resume_session(session_id, cwd, mcp_servers=mcp_servers or [],
                                            additional_directories=additional_directories)
            if replay_from is not None:
                for update in rec.history:
                    await self.client.session_update(session_id, update)
                await self.client.session_update(session_id, s.OtherSessionUpdate(session_update="replay_complete"))
            state = s.RunningSessionStateUpdate() if rec.turn else s.IdleSessionStateUpdate()
            await self.client.session_update(session_id, state)
            rec.active = True
        return s.ResumeSessionResponse()

    async def close_session(self, session_id: str, **_: Any) -> s.CloseSessionResponse:
        if rec := self.sessions.get(session_id):
            async with rec.setup:
                async with rec.changed:
                    if not rec.active:
                        return s.CloseSessionResponse()
                    rec.active = False
                    await self._cancel(rec)
                    turn = rec.turn
                if turn is not None:
                    await asyncio.shield(turn)
                await self.agent.close_session(session_id)
        return s.CloseSessionResponse()

    async def set_config_option(self, session_id: str, **_: Any) -> None:
        rec = self.sessions.get(session_id)
        if not rec or not rec.active:
            raise _unknown(session_id)
        raise RequestError.invalid_params({"reason": "This session advertises no configuration options"})

    async def cancel_session(self, session_id: str, **_: Any) -> None:
        if rec := self.sessions.get(session_id):
            async with rec.changed:
                await self._cancel(rec)

    async def _cancel(self, rec: _Session) -> None:
        rec.generation += 1
        rec.changed.notify_all()
        await self.agent.cancel(rec.info.session_id)

    async def prompt(self, session_id: str, prompt: list[Any], key: str | None = None, **_: Any) -> s.PromptResponse:
        rec = self.sessions.get(session_id)
        if rec is None or not rec.active:
            raise _unknown(session_id)
        blocks: list[v1.TextContentBlock | v1.ResourceContentBlock] = []
        for block in prompt:
            if isinstance(block, s.TextContentBlock):
                blocks.append(v1.TextContentBlock(text=block.text))
            elif isinstance(block, s.ResourceContentBlock):
                blocks.append(v1.ResourceContentBlock(name=block.name, uri=str(block.uri)))
            else:
                raise RequestError.invalid_params({"reason": "Expected text or resource links"})
        if not any(isinstance(block, v1.ResourceContentBlock) or block.text.strip() for block in blocks):
            raise RequestError.invalid_params({"reason": "Prompt is empty"})
        generation = rec.generation
        async with rec.changed:
            token = rec.waiting_keys.setdefault(key, object()) if key else None
            try:
                await rec.changed.wait_for(lambda: rec.turn is None or generation != rec.generation or (
                    key is not None and (key in rec.keys or rec.waiting_keys.get(key) is not token)
                ))
                if generation != rec.generation or not rec.active:
                    raise RequestError.request_cancelled()
                if key in rec.keys:
                    return s.PromptResponse(message_id=rec.keys[key])
                if key and rec.waiting_keys.get(key) is not token:
                    raise RequestError.request_cancelled()
            finally:
                if key and rec.waiting_keys.get(key) is token:
                    del rec.waiting_keys[key]
                    rec.changed.notify_all()
            message_id = uuid4().hex
            if key:
                rec.keys[key] = message_id
            user = s.UserMessageUpdate(message_id=message_id, content=prompt)
            rec.history.append(user)
            rec.assistant_id = uuid4().hex
            rec.turn = asyncio.create_task(self._run(rec, blocks, user, generation))
            return s.PromptResponse(message_id=message_id)

    async def _run(self, rec: _Session, blocks: list[Any], user: s.UserMessageUpdate, generation: int) -> None:
        session_id = rec.info.session_id
        code = -32603
        try:
            async with rec.changed:
                await self.client.session_update(session_id, user)
                await self.client.session_update(session_id, s.RunningSessionStateUpdate())
            if generation != rec.generation:
                reason = "cancelled"
            else:
                reason = (await self.agent.prompt(session_id, blocks)).stop_reason
        except Exception as exc:
            logger.exception("ACP v2 foreground work failed")
            reason = "error"
            # Current v2 adds an Error next to stopReason. The installed preview binding
            # would strip this field, so send just this update via the SDK connection.
            code = exc.code if isinstance(exc, RequestError) else -32603
        async with rec.changed:
            try:
                if reason == "error":
                    await self.notify("session/update", {"sessionId": session_id, "update": {
                        "sessionUpdate": "state_update", "state": "idle", "stopReason": "error",
                        "error": {"code": code, "message": "Nanobot could not complete the prompt; check stderr"},
                    }})
                else:
                    await self.client.session_update(session_id, s.IdleSessionStateUpdate(stop_reason=reason))
            finally:
                rec.turn = None
                rec.changed.notify_all()

    async def session_update(self, session_id: str, update: Any, **_: Any) -> None:
        """Translate only the updates emitted by the shared prompt driver."""
        rec = self.sessions[session_id]
        async with rec.changed:
            if isinstance(update, v1.AgentMessageChunk):
                out = s.AgentMessageChunk(message_id=rec.assistant_id, content=s.TextContentBlock(text=update.content.text))
            elif isinstance(update, (v1.ToolCallStart, v1.ToolCallProgress)):
                out = s.SessionToolCallUpdate(tool_call_id=update.tool_call_id, status=update.status)
                if update.title:
                    out.title = update.title
                rec.assistant_id = uuid4().hex  # The next assistant message follows the tool in the timeline.
            else:
                raise ValueError(f"Unsupported shared ACP update: {type(update).__name__}")
            rec.history.append(out)
            await self.client.session_update(session_id, out)

    async def aclose(self) -> None:
        turns = [rec.turn for rec in self.sessions.values() if rec.turn is not None]
        for turn in turns:
            turn.cancel()
        await asyncio.gather(*turns, return_exceptions=True)
