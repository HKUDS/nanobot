"""Quiet-window batching for ordinary channel text, before session dispatch."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from nanobot.bus.events import INBOUND_META_TURN_ID, InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command.router import normalize_command_text
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META


@dataclass
class _Pending:
    message: InboundMessage
    timer: asyncio.TimerHandle
    on_discard: Callable[[InboundMessage], Awaitable[None]]


def _same_target(a: InboundMessage, b: InboundMessage) -> bool:
    return (
        a.sender_id == b.sender_id and a.channel == b.channel and a.chat_id == b.chat_id
        and a.session_generation == b.session_generation
        and all(a.metadata.get(key) == b.metadata.get(key) for key in (
            "thread_id", "message_thread_id", "reply_to", "reply_to_message_id",
        ))
    )


class InputBuffer:
    def __init__(self, bus: MessageBus) -> None:
        self._bus = bus
        self._pending: dict[str, _Pending] = {}

    @property
    def pending(self) -> bool:
        return bool(self._pending)

    def discard_channel(self, channel: str) -> None:
        for key, entry in list(self._pending.items()):
            if entry.message.channel == channel:
                entry.timer.cancel()
                del self._pending[key]

    def _release(self, key: str) -> None:
        # Already admitted. Hand off synchronously so the next input cannot overtake it.
        self._bus.inbound.put_nowait(self._pending.pop(key).message)

    async def publish(
        self, msg: InboundMessage, delay_ms: int, on_discard: Callable[[InboundMessage], Awaitable[None]],
    ) -> None:
        key = msg.session_key
        if not delay_ms and key not in self._pending:
            await self._bus.publish_inbound(msg)
            return
        self._bus.admission.check()
        text = msg.content.strip()
        batchable = (
            delay_ms > 0 and bool(text) and not text.startswith(("/", "!"))
            and not msg.media and not msg.metadata.get("has_attachments")
            and INBOUND_META_TURN_ID not in msg.metadata and RUNTIME_CONTEXT_INPUT_META not in msg.metadata
        )
        previous = self._pending.pop(key, None)
        if previous:
            previous.timer.cancel()
            prior = previous.message
            if batchable and _same_target(prior, msg) and len(prior.content) + len(msg.content) < 32_768:
                msg.content = f"{prior.content}\n{msg.content}"
            elif normalize_command_text(text).lower() not in {"/stop", "/new"}:
                self._bus.inbound.put_nowait(prior)
                previous = None
        if batchable:
            timer = asyncio.get_running_loop().call_later(delay_ms / 1000, self._release, key)
            self._pending[key] = _Pending(msg, timer, on_discard)
        else:
            await self._bus.publish_inbound(msg)
        # A replaced fragment will never get its own reply. Clean up only after
        # dispatch so a transport round trip cannot delay /stop or reorder input.
        if previous:
            await previous.on_discard(previous.message)
