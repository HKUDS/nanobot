from __future__ import annotations

import asyncio
from collections.abc import Callable, Generator
from contextlib import contextmanager


class RuntimeMaintenanceError(RuntimeError):
    pass


class RuntimeBusyError(RuntimeError):
    pass


class RuntimeAdmission:
    def __init__(self) -> None:
        self._paused = False
        self._active = 0
        self._pending_checks: list[Callable[[], bool]] = []
        self._open = asyncio.Event()
        self._open.set()

    @property
    def paused(self) -> bool:
        return self._paused

    def check(self) -> None:
        if self._paused:
            raise RuntimeMaintenanceError(
                "nanobot is preparing an update. Try again after maintenance finishes."
            )

    async def wait_until_open(self) -> None:
        while self._paused:
            await self._open.wait()

    def register_pending_work(self, check: Callable[[], bool]) -> Callable[[], None]:
        self.check()
        self._pending_checks.append(check)
        registered = True

        def remove() -> None:
            nonlocal registered
            if registered:
                self._pending_checks.remove(check)
                registered = False

        return remove

    @contextmanager
    def activity(self) -> Generator[None, None, None]:
        self.check()
        self._active += 1
        try:
            yield
        finally:
            self._active -= 1

    @contextmanager
    def pause_if_idle(self, has_pending_work: Callable[[], bool]) -> Generator[None, None, None]:
        self.check()
        if self._active or has_pending_work() or any(check() for check in self._pending_checks):
            raise RuntimeBusyError(
                "nanobot has pending work. Finish active tasks and retry the update."
            )
        with self.pause_before_start():
            yield

    @contextmanager
    def pause_before_start(self) -> Generator[None, None, None]:
        self.check()
        if self._active:
            raise RuntimeBusyError("Runtime work has already started")
        self._paused = True
        self._open.clear()
        try:
            yield
        finally:
            self._paused = False
            self._open.set()
