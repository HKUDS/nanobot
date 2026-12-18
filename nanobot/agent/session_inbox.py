"""Pending input and idle-only turns for one session worker's lifetime."""

from __future__ import annotations

import asyncio
import weakref
from collections import deque
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterator, Mapping
from contextlib import asynccontextmanager

from nanobot.bus.events import (
    INBOUND_META_REPLY_TO_AGENT,
    INBOUND_META_RESUMED_TASK,
    INBOUND_META_SEPARATE_TURN,
    InboundMessage,
)
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.utils.cancellation import shield_and_drain


class SessionInbox(asyncio.Queue[InboundMessage]):
    """Runner injection sees only the input FIFO; the worker also drains idle-only turns."""

    def __init__(self, maxsize: int = 0) -> None:
        super().__init__(maxsize)
        self.turns: deque[InboundMessage] = deque()
        self._deferred: deque[InboundMessage] = deque()
        self.waiting_for: tuple[str, str, str] | None = None

    def answers(self, msg: InboundMessage) -> bool:
        if not msg.is_user_input or msg.channel == "system":
            return False
        if msg.metadata.get("goal_requested"):
            return True
        return (
            self.waiting_for == (msg.channel, msg.chat_id, msg.sender_id)
            and (not msg.metadata.get("is_group") or bool(msg.metadata.get(INBOUND_META_REPLY_TO_AGENT)))
        )

    @property
    def deferred(self) -> tuple[InboundMessage, ...]:
        return tuple(self._deferred)

    def defer(self, msg: InboundMessage) -> None:
        self._deferred.append(msg)

    def next_turn(self) -> InboundMessage | None:
        if not self.empty():
            return self.get_nowait()
        if self.turns and not self.waiting_for:
            return self.turns.popleft()
        return self._deferred.popleft() if self._deferred else None

    def drain(self) -> Iterator[InboundMessage]:
        """Only for a detached inbox that can no longer accept work."""
        self.waiting_for = None
        while (msg := self.next_turn()) is not None:
            yield msg


class SessionExecutionClosedError(RuntimeError):
    """Work cannot enter the session dispatcher once it starts shutting down."""


class SessionInboxes(Mapping[str, SessionInbox]):
    """Serialize input admission and hand each nonempty FIFO to one worker."""

    def __init__(
        self, admission: RuntimeAdmission,
        session_lock: Callable[[str], asyncio.Lock], start_worker: Callable[[str, SessionInbox], None],
        prepare_followup: Callable[[SessionInbox, InboundMessage], Awaitable[InboundMessage | None]],
    ) -> None:
        self._admission = admission
        self._session_lock = session_lock
        self._start_worker = start_worker
        self._prepare_followup = prepare_followup
        self._active: dict[str, SessionInbox] = {}
        # Parked inputs own no worker, admission slot or session lock.
        self._waiting: dict[str, SessionInbox] = {}
        self._paused: dict[str, deque[InboundMessage]] = {}
        self._controls: dict[str, dict[asyncio.Event, tuple[asyncio.Task[object] | None, bool]]] = {}
        self._closed = False
        self._admission_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()

    def _admission_lock(self, key: str) -> asyncio.Lock:
        lock = self._admission_locks.get(key)
        if lock is None:
            lock = self._admission_locks[key] = asyncio.Lock()
        return lock

    def queued_count(self, key: str) -> int:
        return sum(len(box.turns) for box in (self.get(key), self._waiting.get(key)) if box is not None)

    def has_held(self, key: str) -> bool:
        return key in self._paused or key in self._waiting

    def waiting(self, key: str) -> bool:
        return key in self._waiting

    def paused_count(self, key: str) -> int:
        return len(self._paused.get(key, ()))

    def pause(self, key: str) -> None:
        # Move only independent work, before cancellation drains the worker's inbox.
        for box in (self._waiting.pop(key, None), self.get(key)):
            if box is not None:
                box.waiting_for = None
                if box.turns:
                    self._paused.setdefault(key, deque()).extend(box.turns)
                    box.turns.clear()

    def forget(self, key: str) -> None:
        self._waiting.pop(key, None)
        self._paused.pop(key, None)

    async def release(self, key: str, *, clear: bool) -> int:
        async with self._admission_lock(key):
            self.check_admission()
            if not clear and (key in self or key in self._waiting or key in self._controls):
                return 0
            with self._admission.activity():
                turns = self._paused.pop(key, deque())
                if turns and not clear:
                    inbox = SessionInbox()
                    for msg in turns:
                        msg.metadata = {**msg.metadata, INBOUND_META_RESUMED_TASK: True}
                    inbox.turns = turns
                    self._active[key] = inbox
                    self._start_worker(key, inbox)
                return len(turns)

    def _put(self, message: InboundMessage) -> None:
        key = message.session_key
        explicit = message.metadata.get("original_command") == "/queue"
        if explicit and key in self._paused:
            self._paused[key].append(message)
            return
        active = self.get(key)
        inbox = active or self._waiting.get(key)
        if inbox is not None and inbox.waiting_for and message.is_user_input:
            if explicit or not inbox.answers(message):
                inbox.turns.append(message)
                return
            self._waiting.pop(key, None)
            inbox.waiting_for = None
        elif active is not None and message.metadata.get(INBOUND_META_SEPARATE_TURN):
            # Only the worker, never the injection callback, consumes independent tasks.
            active.turns.append(message)
            return
        elif active is None:
            inbox = SessionInbox()
        assert inbox is not None
        inbox.put_nowait(message)
        if active is None:
            self._active[key] = inbox
            self._start_worker(key, inbox)

    async def enqueue(self, message: InboundMessage) -> None:
        key = message.session_key
        async with self._admission_lock(key):
            self.check_admission()
            with self._admission.activity():
                if (inbox := self.get(key)) is not None:
                    followup = await self._prepare_followup(inbox, message)
                    if followup is None:
                        return
                    message = followup
                self._put(message)

    async def enqueue_if_idle(self, message: InboundMessage, prepare: Callable[[], Awaitable[bool]]) -> bool:
        """Return False if busy; otherwise prepare under exclusion and enqueue on True."""
        key = message.session_key
        async with self._admission_lock(key):
            self.check_admission()
            with self._admission.activity():
                lock = self._session_lock(key)
                if key in self or key in self._waiting or key in self._controls or lock.locked():
                    return False
                async with lock:
                    await shield_and_drain(self._prepare_and_put(message, prepare))
                    return True

    async def _prepare_and_put(self, message: InboundMessage, prepare: Callable[[], Awaitable[bool]]) -> None:
        if await prepare():
            self._put(message)

    def __getitem__(self, key: str) -> SessionInbox:
        return self._active[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._active)

    def __len__(self) -> int:
        return len(self._active)

    async def close_admission(self) -> None:
        self._closed = True
        # No admitted operation can start a worker after the shutdown snapshot.
        for lock in list(self._admission_locks.values()):
            async with lock:
                pass

    def check_admission(self) -> None:
        if self._closed:
            raise SessionExecutionClosedError("Session execution is closing")

    def detach(self, key: str, inbox: SessionInbox) -> None:
        if self.get(key) is inbox:
            del self._active[key]
            if inbox.waiting_for:
                self._waiting[key] = inbox

    @asynccontextmanager
    async def controlling(self, key: str, *, discard: bool = False) -> AsyncGenerator[None]:
        """Accept work into a replacement inbox without starting its worker yet."""
        self.check_admission()
        finished = asyncio.Event()
        controls = self._controls.setdefault(key, {})
        controls[finished] = (asyncio.current_task(), discard)
        try:
            async with self._admission_lock(key):
                pass  # Join any in-flight admission before snapshotting its worker.
            yield
        finally:
            del controls[finished]
            if not controls:
                del self._controls[key]
            finished.set()

    def is_discarding(self, key: str) -> bool:
        return any(discard for _, discard in self._controls.get(key, {}).values())

    async def wait_for_controls(self, key: str | None = None) -> None:
        current = asyncio.current_task()
        while True:
            groups = self._controls.values() if key is None else (self._controls.get(key, {}),)
            pending = next((
                event for group in groups for event, (owner, _) in group.items()
                if owner is not current
            ), None)
            if pending is None:
                return
            await pending.wait()
