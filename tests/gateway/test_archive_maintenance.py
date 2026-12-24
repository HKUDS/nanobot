import asyncio
import threading
from contextlib import suppress
from datetime import datetime, timedelta

import pytest

from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, TurnRunStatusChanged
from nanobot.gateway import archive_maintenance, idle_vocabulary
from nanobot.runtime_admission import RuntimeBusyError
from nanobot.session.manager import SessionManager
from nanobot.session.state import SessionState
from nanobot.utils import token_encoding


class WorkerTicks:
    def __init__(self):
        self.parked = asyncio.Event()
        self.tick = asyncio.Queue()

    async def sleep(self, delay):
        assert delay > 0
        self.parked.set()
        await self.tick.get()

    async def advance(self):
        self.parked.clear()
        self.tick.put_nowait(None)
        await asyncio.wait_for(self.parked.wait(), 3)


async def test_restart_finds_archives_after_undo_grace_and_waits_for_idle(tmp_path, monkeypatch):
    def open_sessions():
        return SessionManager(tmp_path / 'workspace', sessions_root=tmp_path / 'storage').state

    original = open_sessions()
    keys = ['websocket:first', 'websocket:second', 'websocket:undo']
    try:
        for key in keys:
            await original.import_messages(key, [{'role': 'assistant', 'content': 'compressible ' * 1000}])
        await original.set_archived(keys, True)
    finally:
        await original.aclose()

    state = open_sessions()
    after_archive = datetime.now()
    now = after_archive + timedelta(seconds=10)
    later_cutoff = (after_archive + timedelta(hours=1)).isoformat()

    class Clock:
        @staticmethod
        def now():
            return now

    ticks = WorkerTicks()
    monkeypatch.setattr(archive_maintenance, 'datetime', Clock)
    monkeypatch.setattr(archive_maintenance, 'sleep', ticks.sleep)
    bus = MessageBus()
    worker = asyncio.create_task(archive_maintenance.maintain_archives(
        state, bus.admission, lambda: bus.admission.pause_if_idle(lambda: bus.inbound_size > 0),
    ))
    try:
        await asyncio.wait_for(ticks.parked.wait(), 3)
        await ticks.advance()
        await ticks.advance()
        assert set(await state.archive_candidates(later_cutoff)) == set(keys)
        await state.set_archived(keys[-1:], False)

        now = after_archive + timedelta(hours=2)
        await ticks.advance()
        await bus.publish_inbound(InboundMessage('websocket', 'user', 'first', 'continue'))
        await ticks.advance()
        assert set(await state.archive_candidates(later_cutoff)) == set(keys[:2])
        await bus.consume_inbound()
        with bus.admission.activity():
            await ticks.advance()
            assert set(await state.archive_candidates(later_cutoff)) == set(keys[:2])

        await ticks.advance()
        assert len(await state.archive_candidates(later_cutoff)) == 1
        await ticks.advance()
        assert not await state.archive_candidates(later_cutoff)
        assert set(await state.archived_keys()) == set(keys[:2])
    finally:
        worker.cancel()
        with suppress(asyncio.CancelledError):
            await worker
        await state.aclose()


async def test_inflight_unit_leaves_foreground_capacity_free_and_drains_on_stop(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / 'workspace', sessions_root=tmp_path / 'storage')
    state = SessionState(manager._store, capacity=1, workers=1)
    key = 'websocket:restored'
    await state.import_messages(key, [{'role': 'assistant', 'content': 'hello ' * 1000}])
    await state.set_archived([key], True)
    cutoff = (datetime.now() + timedelta(hours=1)).isoformat()
    started, release = threading.Event(), threading.Event()
    packed = []
    compress = manager._store.compress_archived

    def held_unit(key, cutoff):
        started.set()
        assert release.wait(5)
        packed.append(compress(key, cutoff))
        return packed[-1]

    monkeypatch.setattr(manager._store, 'compress_archived', held_unit)
    monkeypatch.setattr(archive_maintenance, '_ARCHIVE_GRACE', timedelta(0))
    ticks = WorkerTicks()
    monkeypatch.setattr(archive_maintenance, 'sleep', ticks.sleep)
    bus = MessageBus()
    worker = asyncio.create_task(archive_maintenance.maintain_archives(
        state, bus.admission, lambda: bus.admission.pause_if_idle(lambda: False),
    ))
    try:
        await asyncio.wait_for(ticks.parked.wait(), 3)
        await ticks.advance()
        ticks.tick.put_nowait(None)
        assert await asyncio.to_thread(started.wait, 3)
        with pytest.raises(RuntimeBusyError), bus.admission.pause_if_idle(lambda: False):
            pytest.fail('update must not interrupt in-flight storage work')
        assert not await state.compress_archived(key, cutoff)
        await asyncio.wait_for(state.set_archived([key], False), 1)
        assert await asyncio.wait_for(state.archived_keys(), 1) == []

        worker.cancel()
        closing = asyncio.create_task(state.aclose())
        await asyncio.sleep(0)
        assert not worker.done() and not closing.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker, 3)
        await asyncio.wait_for(closing, 3)
        assert packed == [False]
    finally:
        release.set()
        worker.cancel()
        with suppress(asyncio.CancelledError):
            await worker
        await state.aclose()


async def test_maintenance_yields_to_an_already_admitted_sidebar_read(tmp_path):
    state = SessionManager(tmp_path / 'workspace', sessions_root=tmp_path / 'storage').state
    key = 'websocket:cold'
    await state.import_messages(key, [{'role': 'assistant', 'content': 'cold ' * 1000}])
    await state.set_archived([key], True)
    cutoff = (datetime.now() + timedelta(hours=1)).isoformat()
    started, release = threading.Event(), threading.Event()

    def project(rows, _headers):
        started.set()
        assert release.wait(5)
        return [row['key'] for row in rows]

    sidebar = asyncio.create_task(state.query_webui_catalog(project, archived=True, key_patterns=("websocket:*",)))
    try:
        assert await asyncio.to_thread(started.wait, 3)
        assert not await asyncio.wait_for(state.compress_archived(key, cutoff), 1)
        release.set()
        assert await sidebar == [key]
        assert await state.compress_archived(key, cutoff)
    finally:
        release.set()
        await state.aclose()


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
        busy = True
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
