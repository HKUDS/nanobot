"""Release the process vocabulary once all gateway work has gone idle."""

from asyncio import sleep
from collections.abc import Callable
from contextlib import AbstractContextManager, suppress
from time import monotonic

from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnRunStatusChanged
from nanobot.runtime_admission import RuntimeBusyError, RuntimeMaintenanceError
from nanobot.utils.token_encoding import release_token_encoding, token_encoding_loaded


async def watch_idle_vocabulary(
    bus: MessageBus, compact_minutes: Callable[[], int], idle_gate: Callable[[], AbstractContextManager[None]],
) -> None:
    last_turn = monotonic()

    def turn_activity(_: TurnRunStatusChanged) -> None:
        nonlocal last_turn
        last_turn = monotonic()

    unsubscribe = bus.subscribe(turn_activity, TurnRunStatusChanged)
    try:
        while True:
            await sleep(60)
            # Disabled compaction still has the default 15 + 1 minute cache lifetime.
            if not token_encoding_loaded() or monotonic() - last_turn < ((compact_minutes() or 15) + 1) * 60:
                continue
            # Use the gateway's existing atomic idle check; never wait with intake paused.
            # In particular, a running idle archive postpones eviction without renewing the TTL.
            with suppress(RuntimeBusyError, RuntimeMaintenanceError), idle_gate():
                release_token_encoding()
    finally:
        unsubscribe()
