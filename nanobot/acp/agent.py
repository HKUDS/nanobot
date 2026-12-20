"""Session lifetime and streamed nanobot turns, independent of the wire dialect."""

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol
from uuid import uuid4

from acp import RequestError
from loguru import logger

from nanobot.acp.session_mcp import SessionMCP
from nanobot.nanobot import Nanobot
from nanobot.utils.cancellation import task_is_cancelling


@dataclass(frozen=True)
class ToolUpdate:
    id: str
    status: Literal["in_progress", "completed", "failed"]
    title: str | None = None


Emit = Callable[[str, str | ToolUpdate], Awaitable[None]]
StopReason = Literal["end_turn", "max_turn_requests", "cancelled"]


class _Text(Protocol):
    text: str


class _Link(Protocol):
    name: str

    @property
    def uri(self) -> object: ...


def prompt_text(blocks: list[object], text_type: type[_Text], link_type: type[_Link]) -> str:
    parts: list[str] = []
    for block in blocks:
        if isinstance(block, text_type):
            parts.append(block.text)
        elif isinstance(block, link_type):
            parts.append(f"{block.name}: {block.uri}")
        else:
            raise RequestError.invalid_params({"reason": "Expected text or resource links"})
    message = "\n".join(parts)
    if not message.strip():
        raise RequestError.invalid_params({"reason": "Prompt is empty"})
    return message


class NanobotAgent:
    def __init__(self, bot: Nanobot, allow_client_mcp: bool = False) -> None:
        self.bot = bot
        self.allow_client_mcp = allow_client_mcp
        self.sessions: dict[str, asyncio.Task[StopReason] | None] = {}
        self._mcp: dict[str, SessionMCP] = {}
        self._known_sessions: set[str] = set()
        self._setup = asyncio.Lock()
        self._closed = False

    def _session_setup(self, cwd: str, mcp_servers: list[object] | None, kwargs: dict[str, Any]) -> SessionMCP | None:
        if self._closed:
            raise RequestError.invalid_request({"reason": "Initialize the ACP connection first"})
        if mcp_servers and not self.allow_client_mcp:
            raise RequestError.invalid_params({"reason": "Use --allow-client-mcp only with a trusted ACP client"})
        if any(kwargs.get(key) for key in ("additional_directories", "system_prompt", "config_options")):
            raise RequestError.invalid_params({"reason": "Unsupported session options"})
        path = Path(cwd)
        if not path.is_absolute() or path.resolve() != self.bot.runtime.workspace.resolve() or not path.is_dir():
            raise RequestError.invalid_params({
                "reason": "Open the nanobot workspace or start nanobot acp --workspace <project>",
            })
        return SessionMCP(self.bot, mcp_servers, path) if mcp_servers else None

    async def new_session(self, cwd: str, mcp_servers: list[object] | None = None, **kwargs: Any) -> str:
        mcp = self._session_setup(cwd, mcp_servers, kwargs)
        session_id = uuid4().hex
        if mcp:
            self._mcp[session_id] = mcp
        self.sessions[session_id] = None
        self._known_sessions.add(session_id)
        return session_id

    async def resume_session(self, session_id: str, cwd: str, mcp_servers: list[object] | None = None,
                             **kwargs: Any) -> None:
        async with self._setup:
            if session_id not in self._known_sessions:
                raise RequestError.resource_not_found(session_id)
            mcp = self._session_setup(cwd, mcp_servers, kwargs)
            old = self._mcp.get(session_id)
            # Resume supplies the complete current list; an absent list revokes previous servers and credentials.
            if (mcp.servers if mcp else {}) != (old.servers if old else {}):
                if self.sessions.get(session_id) is not None:
                    raise RequestError.invalid_request({"reason": "Wait for the current prompt to finish"})
                # Stop admitting prompts until old connections have been torn down.
                await self._close_session(session_id)
                if mcp:
                    self._mcp[session_id] = mcp
            self.sessions.setdefault(session_id, None)

    async def _close_session(self, session_id: str) -> None:
        if turn := self.sessions.pop(session_id, None):
            if not turn.cancelling():
                turn.cancel()
            await asyncio.gather(turn, return_exceptions=True)
        if mcp := self._mcp.pop(session_id, None):
            # EOF can cancel a session/close handler. Join the provider teardown before releasing ownership.
            cleanup = asyncio.create_task(mcp.aclose())
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                await cleanup
                raise

    async def close_session(self, session_id: str) -> None:
        async with self._setup:
            await self._close_session(session_id)

    async def aclose(self) -> None:
        async with self._setup:
            self._closed = True
            for session_id in list(self._known_sessions):
                await self._close_session(session_id)
            self._known_sessions.clear()

    async def prompt(self, session_id: str, message: str, emit: Emit) -> StopReason:
        if self._closed or session_id not in self.sessions:
            raise RequestError.resource_not_found(session_id)
        if self.sessions[session_id] is not None:
            raise RequestError.invalid_request({"reason": "Wait for the current prompt to finish"})

        turn = asyncio.create_task(self._turn(session_id, message, emit))
        self.sessions[session_id] = turn
        try:
            return await turn
        except asyncio.CancelledError:
            if task_is_cancelling():
                raise
            return "cancelled"
        except RequestError:
            raise
        except Exception:
            logger.exception("ACP prompt failed")
            raise RequestError.internal_error({"reason": "nanobot could not complete the prompt; check stderr"}) from None
        finally:
            if self.sessions.get(session_id) is turn:
                self.sessions[session_id] = None

    async def cancel(self, session_id: str) -> None:
        if (turn := self.sessions.get(session_id)) and not turn.cancelling():
            turn.cancel()

    async def _turn(self, session_id: str, message: str, emit: Emit) -> StopReason:
        streamed = False
        mcp = self._mcp.get(session_id)
        run = await self.bot.run_streamed(
            message, session_key=f"acp:{session_id}", channel="acp", chat_id=session_id,
            tools=await mcp.ready() if mcp else None,
        )
        async with aclosing(run):
            async for event in run.stream_events():
                if event.type == "text.delta" and event.delta:
                    await emit(session_id, event.delta)
                    streamed = True
                elif event.type == "text.completed" and event.resuming:
                    streamed = False
                elif event.type == "tool.started" and event.tool_call_id:
                    await emit(session_id, ToolUpdate(event.tool_call_id, "in_progress", event.name or "Tool"))
                elif event.type in ("tool.completed", "tool.failed") and event.tool_call_id:
                    await emit(session_id, ToolUpdate(event.tool_call_id, "completed" if event.type == "tool.completed" else "failed"))
                    streamed = False  # A later, non-streamed final answer still needs delivery.
            result = await run.wait()
        if result.error:
            raise RequestError.internal_error({"reason": result.failure_error_kind or "Model request failed"})
        if result.content and not streamed:
            await emit(session_id, result.content)
        return "max_turn_requests" if result.stop_reason == "max_iterations" else "end_turn"
