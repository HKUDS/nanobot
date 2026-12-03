"""Deliver committed dialogue changes only to authenticated WebUI subscribers."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Any

from websockets.asyncio.server import ServerConnection

from nanobot.session.active_dialogues import ActiveDialogueUpdate, valid_dialogue_key
from nanobot.session.manager import SessionManager


class ActiveDialogueFeed:
    def __init__(self, sessions: SessionManager | None, authorized: set[ServerConnection],
                 send: Callable[..., Awaitable[None]]) -> None:
        self._sessions = sessions
        self._authorized = authorized
        self._send = send
        self._subscribers: set[ServerConnection] = set()
        self._unsubscribe: Callable[[], None] | None = None
        self._pending: deque[ActiveDialogueUpdate] = deque()
        self._drain_task: asyncio.Task[None] | None = None
        self._delivery = asyncio.Lock()

    def _changed(self, change: ActiveDialogueUpdate) -> None:
        if self._subscribers:
            self._pending.append(change)
            if self._drain_task is None or self._drain_task.done():
                self._drain_task = asyncio.create_task(self._drain())

    async def _drain(self) -> None:
        async with self._delivery:
            while self._pending:
                update = self._pending.popleft()
                for client in self._subscribers & self._authorized:
                    await self._send(client, 'active_dialogues', **update)

    def discard(self, connection: ServerConnection) -> None:
        self._subscribers.discard(connection)
        if not self._subscribers and self._unsubscribe is not None:
            self._unsubscribe()
            self._unsubscribe = None
            self._pending.clear()

    async def close(self) -> None:
        for connection in tuple(self._subscribers):
            self.discard(connection)
        if self._drain_task is not None:
            await self._drain_task

    async def command(self, connection: ServerConnection, envelope: dict[str, Any]) -> None:
        if connection not in self._authorized or self._sessions is None:
            await self._send(connection, 'error', detail='access_denied')
            return
        state = self._sessions.state
        if envelope['type'] == 'get_active_dialogues':
            async with self._delivery:
                self._subscribers.add(connection)
                if self._unsubscribe is None:
                    self._unsubscribe = state.observe_active_dialogues(self._changed)
                snapshot = await state.active_dialogues()
                await self._send(connection, 'active_dialogues', **snapshot)
            return
        key = envelope.get('key')
        hints = envelope.keys() - {'type', 'key'}
        if (not isinstance(key, str) or not valid_dialogue_key(key) or not hints
                or not hints <= {'viewed', 'queued', 'unread'}
                or any(not isinstance(envelope[h], bool) for h in hints)
                or envelope.get('viewed', True) is not True):
            await self._send(connection, 'error', detail='invalid_active_dialogue')
            return
        accepted = await state.update_active_dialogue(key, viewed=envelope.get('viewed', False),
                                                      unread=envelope.get('unread'), queued=envelope.get('queued'))
        if not accepted:
            await self._send(connection, 'error', detail='active_dialogue_unavailable')
