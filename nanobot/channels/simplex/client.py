from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Any, cast
from uuid import uuid4

from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed

from nanobot.bus.delivery import ChannelNotReadyError

_COMMAND_TIMEOUT_S = 30.0
_MAX_FRAME_BYTES = 16 * 1024 * 1024


class SimplexCommandError(RuntimeError):
    def __init__(self, response: dict[str, Any]) -> None:
        self.kinds = frozenset(_error_kinds(response.get("chatError")))
        super().__init__(f"simplex-chat rejected the command: {', '.join(sorted(self.kinds)) or 'unknown'}")


def _error_kinds(value: object) -> list[str]:
    if not isinstance(value, dict):
        return []
    error = cast(dict[str, object], value)
    kind = error.get("type")
    return [
        *([kind] if isinstance(kind, str) else []),
        *(name for nested in error.values() for name in _error_kinds(nested)),
    ]


class SimplexClient:
    def __init__(self, ws: ClientConnection) -> None:
        self._ws = ws
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._events: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._reader = asyncio.create_task(self._read())

    @classmethod
    @asynccontextmanager
    async def open(cls, url: str) -> AsyncGenerator[SimplexClient]:
        async with connect(url, max_size=_MAX_FRAME_BYTES, proxy=None) as ws:
            client = cls(ws)
            try:
                yield client
            finally:
                client._reader.cancel()
                await asyncio.gather(client._reader, return_exceptions=True)

    async def events(self) -> AsyncGenerator[dict[str, Any]]:
        while (event := await self._events.get()) is not None:
            yield event
        await self._reader

    async def _read(self) -> None:
        try:
            async for raw in self._ws:
                try:
                    payload: object = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(payload, dict):
                    continue
                frame = cast(dict[str, Any], payload)
                response = frame.get("resp")
                if not isinstance(response, dict):
                    continue
                corr_id = frame.get("corrId")
                if not corr_id:
                    self._events.put_nowait(cast(dict[str, Any], response))
                elif (future := self._pending.pop(corr_id, None)) and not future.done():
                    future.set_result(cast(dict[str, Any], response))
        except ConnectionClosed:
            pass
        finally:
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("simplex-chat disconnected"))
            self._pending.clear()
            self._events.put_nowait(None)

    async def command(self, command: str) -> dict[str, Any]:
        corr_id = uuid4().hex
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[corr_id] = future
        try:
            try:
                await self._ws.send(json.dumps({"corrId": corr_id, "cmd": command}, ensure_ascii=False))
            except ConnectionClosed as exc:
                raise ChannelNotReadyError("simplex-chat is not connected") from exc
            response = await asyncio.wait_for(future, _COMMAND_TIMEOUT_S)
        finally:
            self._pending.pop(corr_id, None)
        if response.get("type") == "chatCmdError":
            raise SimplexCommandError(response)
        return response

    async def close(self) -> None:
        await self._ws.close()
