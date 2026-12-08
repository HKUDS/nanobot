"""Negotiate once per stdio connection; let the official SDK serve the selected dialect."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any, cast

from acp import Agent, RequestError, stdio_streams
from acp.agent.connection import AgentSideConnection
from acp.connection import Connection, MethodHandler
from acp.experimental import v2
from pydantic import ValidationError

from nanobot.acp.agent import NanobotAgent
from nanobot.acp.v1 import V1Agent
from nanobot.acp.v2 import V2Agent, WirePrompt

if TYPE_CHECKING:
    from nanobot.nanobot import Nanobot


async def serve(bot: Nanobot, *, version: str = "auto", allow_client_mcp: bool = False) -> None:
    async with bot:
        await run_protocol(NanobotAgent(bot, allow_client_mcp=allow_client_mcp), version)


class _Handshake:
    """SDK 1.1.0's experimental router predates -32022 and repeat initialization."""

    def __init__(self, v1_agent: V1Agent, v2_agent: V2Agent, supported: list[int]) -> None:
        self.v1, self.v2, self.supported = v1_agent, v2_agent, supported
        self.conn: Connection
        self.handler: MethodHandler | None = None
        self.selected = 0
        self.used = False
        self.lock = asyncio.Lock()

    async def __call__(self, method: str, params: object, notification: bool) -> Any:
        if params is not None and not isinstance(params, dict):
            raise RequestError.invalid_params({"reason": "Expected an object"})
        # JSON object keys from the SDK transport are strings; validate values per method.
        body = {} if params is None else cast(dict[str, Any], params)
        try:
            return await self.dispatch(method, body, notification)
        except ValidationError as exc:
            # SDK error payloads may contain non-JSON validator context (e.g. ValueError).
            # Bad input must still receive an answer; don't echo client secrets in diagnostics.
            raise RequestError.invalid_params({"errors": exc.errors(include_input=False, include_context=False)}) from None

    async def dispatch(self, method: str, params: dict[str, Any], notification: bool) -> Any:
        async with self.lock:
            if method == "initialize" and not notification:
                if self.used:
                    raise RequestError.invalid_request({"reason": "Session operations have already started"})
                return await self.initialize(params)
            if self.handler is None:
                raise RequestError.invalid_request({"reason": "Initialize the ACP connection first"})
            self.used = True
            handler = self.handler
        if self.selected == 2:
            if method == "session/prompt" and not notification:
                # The current preview added idempotencyKey after the SDK's alpha.7 schema.
                prompt = WirePrompt.model_validate(params)
                return await self.v2.prompt(prompt.session_id, prompt.prompt, key=prompt.idempotency_key)
            if method in ("session/new", "session/resume"):
                if params.get("additionalDirectories") or params.get("configOptions") or params.get("systemPrompt") is not None:
                    raise RequestError.invalid_params({"reason": "Unsupported session options"})
                self.v2.validate_mcp(params.get("mcpServers"))
        # ACP _meta keys are opaque. Both SDK dialects expand them into kwargs,
        # which could otherwise replace validated session IDs or MCP parameters.
        if "_meta" in params:
            params = {k: v for k, v in params.items() if k != "_meta"}
        return await handler(method, params, notification)

    async def initialize(self, params: dict[str, Any]) -> Any:
        requested = params.get("protocolVersion")
        if type(requested) is not int or not 0 <= requested <= 65535:
            raise RequestError.invalid_params({"reason": "protocolVersion must be an integer from 0 to 65535"})
        selected = max((v for v in self.supported if v <= requested), default=0)
        if not selected:
            raise RequestError(-32022, "Unsupported protocol version", {"requested": requested, "supported": self.supported})
        init = {k: v for k, v in params.items() if k != "_meta"}
        init["protocolVersion"] = selected
        if selected == 2:
            try:
                v2.schema.InitializeRequest.model_validate(init)
            except ValidationError:
                if requested == selected:
                    raise
                # A newer client's fields need not parse in the selected version.
                # Nanobot needs neither client identity nor client capabilities.
                init = {"protocolVersion": 2, "info": {"name": "unknown", "version": "unknown"}}
            _, handler = v2.AgentSideConnection.attach(lambda _: self.v2, self.conn)
        else:
            from acp.schema import InitializeRequest

            if requested > selected:
                init = {"protocolVersion": 1}
            InitializeRequest.model_validate(init)
            _, handler = AgentSideConnection.attach(cast(Agent, self.v1), self.conn)
        result = await handler("initialize", init, False)
        self.selected, self.handler = selected, handler
        return result


async def run_protocol(agent: NanobotAgent, version: str = "auto") -> None:
    """Serve one stdio connection. Caller owns the bot context; we own agent cleanup."""
    if version not in {"auto", "1", "2"}:
        raise ValueError("ACP version must be auto, 1, or 2")
    v2_agent = V2Agent(agent)
    router = _Handshake(V1Agent(agent), v2_agent, [1, 2] if version == "auto" else [int(version)])
    try:
        reader, writer = await stdio_streams(limit=50 * 1024 * 1024)
        async with Connection(router, writer, reader, listening=False) as conn:
            router.conn = conn
            v2_agent.notify = conn.send_notification
            await conn.main_loop()
    finally:
        try:
            await v2_agent.aclose()
        finally:
            await agent.aclose()
