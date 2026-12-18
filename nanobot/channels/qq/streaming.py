"""QQ C2C cumulative Markdown frames. One instance per reply segment."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from typing import Any, Literal, cast

# None means that the request was never submitted.
Post = Callable[[dict[str, Any]], Awaitable[tuple[int, Any] | None]]
# Local safety margins measured from receipt, not guaranteed platform limits.
OPEN_BEFORE = 285
SEAL_AT = 290
MAX_CHARS = 4000
INTERVAL = 0.5


class UnconfirmedDeliveryError(RuntimeError):
    """A write may have succeeded. Retrying the answer could duplicate it."""


class ReplyStream:
    def __init__(self, message_id: str, sequence: int, received: float, post: Post):
        self.message_id = message_id
        self.sequence = sequence
        self.received = received
        self.post = post
        self.buffer = ""
        self.visible = ""
        self._id: str | None = None
        self._index = 0
        self._next = 0.0
        self._state: Literal["open", "closed", "uncertain"] = "open"
        self._lock = asyncio.Lock()
        self._timer: asyncio.Task[None] | None = None
        self._wake_at = 0.0

    async def _write(self, text: str, *, done: bool) -> None:
        loop = asyncio.get_running_loop()
        if done:
            await asyncio.sleep(max(0, self._next - loop.time()))
        frame = {
            "input_mode": "replace", "input_state": 10 if done else 1,
            "content_type": "markdown", "content_raw": text,
            "msg_id": self.message_id, "event_id": self.message_id,
            "msg_seq": self.sequence, "index": self._index,
        }
        if self._id:
            frame["stream_msg_id"] = self._id
        # Set this before awaiting I/O. Cancellation can hide a successful POST.
        self._state = "uncertain"
        try:
            response = await self.post(frame)
        except Exception:
            return
        if response is None or response[0] in {400, 401, 403, 404, 405, 413, 415, 422, 429}:
            if not self.visible:
                self._state = "closed"
            return
        status, body = response
        receipt = cast(dict[str, Any], body).get("id") if isinstance(body, dict) else None
        if (not 200 <= status < 300 or not isinstance(receipt, str)
                or not re.fullmatch(r"\S{1,512}", receipt)
                or self._id and receipt != self._id):
            return
        self._id = receipt
        self.visible = text
        self._index += 1
        self._next = loop.time() + INTERVAL
        self._state = "closed" if done else "open"

    async def append(self, delta: str) -> None:
        async with self._lock:
            now = asyncio.get_running_loop().time()
            if self._state != "open" or now >= self.received + OPEN_BEFORE:
                return
            self.buffer = (self.buffer + delta).lstrip()[:MAX_CHARS]
            text = self.buffer.rstrip()
            if not text or text == self.visible:
                return
            if now >= self._next:
                await self._flush(text)
            else:
                self._schedule(min(self._next, self.received + SEAL_AT))

    async def _flush(self, text: str) -> None:
        self._disarm()
        await self._write(text, done=False)
        if self._state == "open":
            self._schedule(self.received + SEAL_AT)

    def _schedule(self, when: float) -> None:
        # One wake-up for the trailing update or the early close, whichever comes first.
        if self._timer and self._wake_at == when:
            return
        self._disarm()
        self._wake_at = when
        self._timer = asyncio.create_task(self._wake(when))

    async def _wake(self, when: float) -> None:
        loop = asyncio.get_running_loop()
        await asyncio.sleep(max(0, when - loop.time()))
        async with self._lock:
            if loop.time() >= self.received + SEAL_AT:
                await self._seal(self.buffer.rstrip())
            else:
                await self._flush(self.buffer.rstrip())

    def _disarm(self) -> None:
        if self._timer and self._timer is not asyncio.current_task():
            self._timer.cancel()
        self._timer = None

    async def _seal(self, text: str) -> None:
        self._disarm()
        if self.visible and self._state == "open":
            await self._write(text, done=True)

    async def seal(self, *, flush: bool = False) -> None:
        """Keep buffered tool text, but freeze only acknowledged text on cancellation."""
        async with self._lock:
            await self._seal(self.buffer.rstrip() if flush else self.visible)

    async def finish(self, answer: str) -> str:
        """Return only the text that still needs ordinary delivery."""
        async with self._lock:
            if self._state == "uncertain":
                raise UnconfirmedDeliveryError("QQ stream receipt missing or invalid")
            if not self.visible:
                return answer
            if not answer.startswith(self.visible):
                await self._seal(self.visible)
                raise UnconfirmedDeliveryError("QQ stream prefix differs from final answer")
            await self._seal(answer[:MAX_CHARS])
            if self._state != "closed":
                raise UnconfirmedDeliveryError("QQ stream completion unconfirmed")
            return answer[len(self.visible):]
