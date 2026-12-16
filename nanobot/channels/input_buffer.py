"""Quiet-window batching for ordinary channel text, before session dispatch."""

from __future__ import annotations

import asyncio

from nanobot.bus.events import INBOUND_META_TURN_ID, InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command.router import normalize_command_text
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META


class InputBuffer:
    def __init__(self, bus: MessageBus) -> None:
        self._bus = bus
        self._pending: dict[str, tuple[InboundMessage, asyncio.TimerHandle]] = {}

    @property
    def pending(self) -> bool:
        return bool(self._pending)

    def discard_channel(self, channel: str) -> None:
        for key, (msg, timer) in list(self._pending.items()):
            if msg.channel == channel:
                timer.cancel()
                del self._pending[key]

    def _release(self, key: str) -> None:
        msg, _ = self._pending.pop(key)
        # Already admitted. Hand off synchronously so the next input cannot overtake it.
        self._bus.inbound.put_nowait(msg)

    def hold(self, msg: InboundMessage, delay_ms: int) -> bool:
        key = msg.session_key
        if not delay_ms and key not in self._pending:
            return False
        self._bus.admission.check()
        text = msg.content.strip()
        batchable = (
            delay_ms > 0 and bool(text) and not text.startswith(("/", "!")) and not msg.media
            and INBOUND_META_TURN_ID not in msg.metadata and RUNTIME_CONTEXT_INPUT_META not in msg.metadata
        )
        if previous := self._pending.get(key):
            prior, timer = previous
            timer.cancel()
            if normalize_command_text(text).lower() in {"/stop", "/new"}:
                del self._pending[key]
                return False
            if (
                batchable and prior.sender_id == msg.sender_id and prior.channel == msg.channel
                and prior.chat_id == msg.chat_id and prior.session_generation == msg.session_generation
                and prior.metadata.get("thread_id") == msg.metadata.get("thread_id")
                and prior.metadata.get("message_thread_id") == msg.metadata.get("message_thread_id")
                and len(prior.content) + len(msg.content) < 32_768
            ):
                msg.content = f"{prior.content}\n{msg.content}"
            else:
                self._release(key)
        if not batchable:
            return False
        timer = asyncio.get_running_loop().call_later(delay_ms / 1000, self._release, key)
        self._pending[key] = msg, timer
        return True
