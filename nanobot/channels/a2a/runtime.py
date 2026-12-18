"""A2A v0.3 JSON-RPC transport. Protocol and SSE lifecycles belong to the SDK."""

from __future__ import annotations

import asyncio
import hashlib
import json
import socket
from collections import deque
from collections.abc import Generator
from contextlib import contextmanager, suppress
from time import monotonic
from typing import Any

import uvicorn
from a2a.server.agent_execution import AgentExecutor, RequestContext
from a2a.server.apps import A2AStarletteApplication
from a2a.server.context import ServerCallContext
from a2a.server.events import EventQueue
from a2a.server.request_handlers import DefaultRequestHandler
from a2a.server.tasks import InMemoryTaskStore, TaskUpdater
from a2a.types import (
    AgentCapabilities,
    AgentCard,
    AgentSkill,
    Part,
    Task,
    TaskNotCancelableError,
    TaskState,
    TextPart,
)
from a2a.utils import new_agent_text_message, new_task
from a2a.utils.errors import ServerError
from pydantic import Field
from starlette.requests import Request
from starlette.responses import PlainTextResponse
from starlette.types import Receive, Scope, Send

from nanobot.bus.delivery import DeliveryRejectedError
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import (
    CommandResultEvent,
    ProgressEvent,
    StreamedResponseEvent,
    TurnFailureNotice,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.config_base import Base


class A2AConfig(Base):
    enabled: bool = False
    port: int = Field(default=8000, gt=0, le=65535)
    agent_name: str = "nanobot"
    agent_url: str = "http://localhost:8000/"
    agent_description: str = "Nanobot AI Agent"
    skills: list[AgentSkill] = Field(default_factory=list)
    allow_from: list[str] = Field(default_factory=list)
    task_retention_days: int = Field(default=14, gt=0)


def _caller(context: ServerCallContext | None) -> str:
    if context is None:
        raise ValueError("Missing A2A call context")
    return str(context.state["headers"]["x-user-id"])


class _TaskStore(InMemoryTaskStore):
    def __init__(self, ttl: float):
        super().__init__()
        self.ttl = ttl
        self.owners: dict[str, str] = {}
        self.expiry: deque[tuple[float, str]] = deque()

    async def maintain(self) -> None:
        while True:
            await asyncio.sleep(60)
            await self.prune()

    async def prune(self) -> None:
        while self.expiry and self.expiry[0][0] <= monotonic():
            _, task_id = self.expiry.popleft()
            await self.delete(task_id)
            self.owners.pop(task_id, None)

    async def get(self, task_id: str, context: ServerCallContext | None = None) -> Task | None:
        await self.prune()
        if self.owners.get(task_id) != _caller(context):
            return None
        return await super().get(task_id, context)

    async def save(self, task: Task, context: ServerCallContext | None = None) -> None:
        owner = _caller(context)
        if self.owners.setdefault(task.id, owner) != owner:
            raise PermissionError("Task owner mismatch")
        await super().save(task, context)
        if task.status.state in {TaskState.completed, TaskState.failed, TaskState.canceled, TaskState.rejected}:
            self.expiry.append((monotonic() + self.ttl, task.id))


class _Executor(AgentExecutor):
    def __init__(self, channel: A2AChannel):
        self.channel = channel
        self.pending: dict[str, tuple[TaskUpdater, asyncio.Future[None]]] = {}

    async def execute(self, context: RequestContext, event_queue: EventQueue) -> None:
        if not context.message or context.current_task:
            raise ValueError("Send a new message with a contextId to continue a conversation")
        task = new_task(context.message)
        sender = _caller(context.call_context)
        session = hashlib.sha256(json.dumps([sender, task.context_id]).encode()).hexdigest()
        updater = TaskUpdater(event_queue, task.id, task.context_id)
        done = asyncio.get_running_loop().create_future()
        self.pending[task.id] = (updater, done)
        try:
            await event_queue.enqueue_event(task)
            await updater.start_work()
            await self.channel.bus.publish_inbound(InboundMessage(
                channel=self.channel.name, chat_id=task.id, sender_id=sender,
                content=context.get_user_input(), session_key_override=f"{self.channel.name}:{session}",
                requires_independent_turn=True,
            ))
            await done
        finally:
            self.pending.pop(task.id, None)

    async def cancel(self, context: RequestContext, event_queue: EventQueue) -> None:
        pending = self.pending.get(context.task_id or "")
        if pending is None or pending[1].done():
            raise ServerError(error=TaskNotCancelableError())
        # The SDK passes a tap to this RPC. Publishing to the parent wakes
        # both the original request and the tap, including resubscribers.
        await pending[0].cancel()
        pending[1].set_result(None)


class _GatewayServer(uvicorn.Server):
    @contextmanager
    def capture_signals(self) -> Generator[None, None, None]:
        # The gateway owns process signals; stopping a channel only stops its listener.
        yield


class A2AChannel(BaseChannel):
    name = "a2a"
    display_name = "Agent-to-Agent (A2A)"
    preserve_turn_failure_event = True

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        return A2AConfig().model_dump(by_alias=True)

    def __init__(self, config: A2AConfig | dict[str, Any], bus: MessageBus):
        self.config = A2AConfig.model_validate(config)
        super().__init__(self.config, bus)
        self.executor = _Executor(self)
        self.store = _TaskStore(self.config.task_retention_days * 86400)
        card = AgentCard(
            name=self.config.agent_name, url=self.config.agent_url, description=self.config.agent_description,
            version="1", capabilities=AgentCapabilities(streaming=True), skills=self.config.skills,
            default_input_modes=["text/plain"], default_output_modes=["text/plain"],
        )
        self._sdk_app = A2AStarletteApplication(
            card, DefaultRequestHandler(self.executor, self.store),
        ).build()
        self._server: _GatewayServer | None = None
        self._stopped = asyncio.Event()

    async def app(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] == "POST":
            if self._server and self._server.should_exit:
                await PlainTextResponse("Channel stopping", status_code=503)(scope, receive, send)
                return
            caller = Request(scope).headers.get("x-user-id")
            allowed = self.config.allow_from
            if not caller or (caller not in allowed and "*" not in allowed):
                await PlainTextResponse("Forbidden", status_code=403)(scope, receive, send)
                return
        await self._sdk_app(scope, receive, send)

    async def start(self) -> None:
        server = _GatewayServer(uvicorn.Config(
            self.app, interface="asgi3", lifespan="off", log_config=None, timeout_graceful_shutdown=3,
        ))
        self._server = server
        self._stopped.clear()
        self._running = True
        maintenance = asyncio.create_task(self.store.maintain())
        try:
            with socket.create_server(("127.0.0.1", self.config.port)) as listener:
                await server.serve(sockets=[listener])
        finally:
            maintenance.cancel()
            with suppress(asyncio.CancelledError):
                await maintenance
            self._running = False
            self._server = None
            self._stopped.set()

    async def stop(self) -> None:
        if self._server:
            self._server.should_exit = True
        async with asyncio.timeout(5):
            for updater, done in list(self.executor.pending.values()):
                if not done.done():
                    await updater.cancel()
                    done.set_result(None)
            if self._server:
                await self._stopped.wait()

    async def send(self, msg: OutboundMessage) -> None:
        pending = self.executor.pending.get(msg.chat_id)
        if not pending or pending[1].done():
            raise DeliveryRejectedError("A2A task is no longer active")
        updater, done = pending
        if isinstance(msg.event, ProgressEvent):
            await updater.update_status(TaskState.working, new_agent_text_message(msg.content))
        elif isinstance(msg.event, TurnFailureNotice):
            await updater.failed(new_agent_text_message(msg.content))
            done.set_result(None)
        elif msg.event is None or isinstance(msg.event, CommandResultEvent | StreamedResponseEvent):
            await updater.add_artifact([Part(root=TextPart(text=msg.content))])
            await updater.complete()
            done.set_result(None)
