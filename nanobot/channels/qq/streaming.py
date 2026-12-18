"""QQ C2C cumulative Markdown frames, one stream per reply segment."""

import asyncio
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal, cast

# Local safety margins from receipt, not guaranteed platform limits.
OPEN_BEFORE = 285
SEAL_AT = 290
MAX_CHARS = 4000
INTERVAL = 0.5


class UnconfirmedDeliveryError(RuntimeError):
    """A write may have succeeded. Replaying the answer could duplicate it."""


@dataclass
class ReplyStream:
    message_id: str
    sequence: int
    received: float
    post: Callable[[dict[str, Any]], Awaitable[tuple[int, Any] | None]]
    stream_id: str
    visible: str = ""
    _buffer: str = ""
    _id: str | None = None
    _index: int = 0
    _next: float = 0
    _state: Literal["open", "closed", "uncertain"] = "open"
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    _timer: asyncio.Task[None] | None = None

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
        # Cancellation or a lost response may hide a successful POST.
        self._state = "uncertain"
        try:
            response = await self.post(frame)
        except Exception:
            return
        if response is None or (not self.visible and response[0] in {400, 401, 403, 404, 405, 413, 415, 422, 429}):
            self._state = "closed"
            return
        status, body = response
        receipt = cast(dict[str, Any], body).get("id") if isinstance(body, dict) else None
        if (not 200 <= status < 300 or not isinstance(receipt, str)
                or not re.fullmatch(r"\S{1,512}", receipt) or self._id and receipt != self._id):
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
            pending = self._buffer.rstrip() != self.visible
            self._buffer = (self._buffer + delta).lstrip()[:MAX_CHARS]
            text = self._buffer.rstrip()
            if text == self.visible or (pending and now < self._next):
                return
            if self._timer:
                self._timer.cancel()
            if now >= self._next:
                await self._write(text, done=False)
            if self._state == "open":
                self._timer = asyncio.create_task(self._flush_and_close())

    async def _flush_and_close(self) -> None:
        # One pending flush at most. Later deltas simply extend its buffer.
        loop = asyncio.get_running_loop()
        if self._buffer.rstrip() != self.visible:
            await asyncio.sleep(max(0, self._next - loop.time()))
            async with self._lock:
                await self._write(self._buffer.rstrip(), done=False)
        if self._state == "open":
            await asyncio.sleep(max(0, self.received + SEAL_AT - loop.time()))
            async with self._lock:
                await self._write(self.visible, done=True)

    async def finish(self, answer: str | None = None, *, flush: bool = False) -> str:
        """Return only unsent text. On cancellation freeze the acknowledged prefix."""
        async with self._lock:
            if self._timer:
                self._timer.cancel()
            text = self._buffer.rstrip() if flush else self.visible
            if answer is not None and answer.startswith(self.visible):
                text = answer[:MAX_CHARS]
            if self.visible and self._state == "open":
                await self._write(text, done=True)
            if answer is None:
                return ""
            if self._state == "uncertain" or not answer.startswith(self.visible):
                raise UnconfirmedDeliveryError("QQ stream receipt or final prefix unconfirmed")
            return answer[len(self.visible):]
