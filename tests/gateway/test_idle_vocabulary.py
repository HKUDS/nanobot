import asyncio

import pytest

from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, TurnRunStatusChanged
from nanobot.gateway import idle_vocabulary
from nanobot.utils import token_encoding


@pytest.mark.parametrize(('compact_minutes', 'ttl'), [(2, 180), (0, 960)])
async def test_gateway_expires_vocabulary_after_last_turn_and_idle_archive(monkeypatch, compact_minutes, ttl):
    bus = MessageBus()
    now = 0
    busy = False
    ticks = asyncio.Queue()
    checked = asyncio.Event()

    async def tick(_seconds):
        nonlocal now
        checked.set()
        now = await ticks.get()

    async def advance(to):
        checked.clear()
        ticks.put_nowait(to)
        await asyncio.wait_for(checked.wait(), 2)

    monkeypatch.setattr(idle_vocabulary, 'monotonic', lambda: now)
    monkeypatch.setattr(idle_vocabulary, 'sleep', tick)
    monkeypatch.setattr(token_encoding, '_encoding', object())
    watcher = asyncio.create_task(idle_vocabulary.watch_idle_vocabulary(
        bus, lambda: compact_minutes, lambda: bus.admission.pause_if_idle(lambda: busy),
    ))
    try:
        await checked.wait()
        await advance(ttl - 1)
        assert token_encoding.token_encoding_loaded()
        await bus.publish(TurnRunStatusChanged(RuntimeEventContext('cli', 'other', 'cli:other'), 'idle'))
        await advance(ttl)
        assert token_encoding.token_encoding_loaded()
        busy = True  # The gateway still has an idle archive in flight.
        await advance(2 * ttl)
        assert token_encoding.token_encoding_loaded()
        busy = False
        await advance(2 * ttl + 60)
        assert not token_encoding.token_encoding_loaded()
        assert not bus.admission.paused
    finally:
        watcher.cancel()
        with pytest.raises(asyncio.CancelledError):
            await watcher
