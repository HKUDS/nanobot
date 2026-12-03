from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Barrier

import pytest

from nanobot.session import active_dialogues as activity
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import Session, SessionManager


def snapshot(sessions):
    with sessions._store.transaction(write=False) as db:
        return sessions._store.dialogues.snapshot(db)


def patch(sessions, key, **hints):
    with sessions._store.transaction() as db:
        return sessions._store.dialogues.update(db, key, **hints)


def test_expiry_restart_archive_rollback_and_readmission(tmp_path, monkeypatch):
    now = 2_000_000_000_000
    monkeypatch.setattr(activity, 'now_ms', lambda: now)
    sessions = SessionManager(tmp_path)
    a, b = 'websocket:a', 'websocket:b'
    sessions.save(Session(key=a))
    sessions.save(Session(key=b))
    events = []
    sessions._store.dialogue_observer = events.append
    patch(sessions, a, viewed=True)
    sessions.append_history(b, [HistoryFact(HistoryKind.COMPLETION, created_at_ms=now)])
    before = snapshot(sessions)
    assert [r['key'] for r in before['rows']] == [a, b]
    assert before['rows'][0]['viewed_until_ms'] == now + activity.VIEW_MS
    assert before['rows'][1]['active_until_ms'] == now + activity.INTERACTION_MS
    assert len(events) == 2
    with pytest.raises(ValueError, match='rollback'):
        with sessions._store.transaction():
            sessions._store.set_archived([b], True)
            patch(sessions, a, unread=True)
            raise ValueError('rollback')
    assert len(events) == 2 and snapshot(sessions) == before
    sessions._store.set_archived([b], True)
    assert events[-1]['removed'] == [b] and not patch(sessions, b, viewed=True)
    sessions._store.set_archived([b], False)
    assert events[-1]['rows'][0]['sequence'] > before['revision']
    last = snapshot(sessions)
    sessions = SessionManager(tmp_path)
    assert snapshot(sessions) == last
    now += activity.INTERACTION_MS
    assert [r['key'] for r in snapshot(sessions)['rows']] == [a]
    patch(sessions, b, queued=True)
    readmitted = snapshot(sessions)['rows'][1]
    assert readmitted['sequence'] > last['revision']
    patch(sessions, b, queued=False)
    now += activity.VIEW_MS
    assert snapshot(sessions)['rows'] == []
    patch(sessions, a, viewed=True)
    assert snapshot(sessions)['rows'][0]['sequence'] > readmitted['sequence']
    sessions.delete_session(a)
    assert snapshot(sessions)['rows'] == []


def test_concurrent_sparse_hints_keep_one_sequence_and_both_reasons(tmp_path):
    sessions = SessionManager(tmp_path)
    key = 'websocket:shared'
    sessions.save(Session(key=key))
    barrier = Barrier(2)

    def apply(hint):
        barrier.wait(timeout=5)
        return patch(sessions, key, **{hint: True})

    with ThreadPoolExecutor(2) as workers:
        assert list(workers.map(apply, ['unread', 'queued'])) == [True, True]
    result = snapshot(sessions)
    row, = result['rows']
    assert row['unread'] and row['queued'] and row['sequence'] == 1 and result['revision'] == 2


def test_per_key_query_shape_and_unchanged_stream(tmp_path, monkeypatch):
    sessions = SessionManager(tmp_path)
    target = 'websocket:target'
    sessions.save(Session(key=target))
    with sessions._store.transaction():
        for i in range(400):
            sessions.save(Session(key=f'websocket:cold-{i}'))
    monkeypatch.setattr(sessions, 'list_session_metadata', lambda: pytest.fail('navigation read the catalog'))
    events = []
    sessions._store.dialogue_observer = events.append
    monkeypatch.setattr(activity, 'now_ms', lambda: 2_000_000_000_000)
    with sessions._store.transaction() as db:
        statements = []
        db.set_trace_callback(statements.append)
        patch(sessions, target, viewed=True, queued=True)
        written = db.total_changes
        first = len(statements)
        for _ in range(5):
            patch(sessions, target, viewed=True, queued=True)
        db.set_trace_callback(None)
        assert db.total_changes == written
        assert len(statements) - first == 10  # one indexed header + one activity row per no-op
        selects = [s for s in statements[:first] if s.startswith('SELECT')]
        for sql in selects:
            plan = [r[3] for r in db.execute('EXPLAIN QUERY PLAN ' + sql)]
            assert all('SCAN ' not in step for step in plan), plan
        plan = [r[3] for r in db.execute('EXPLAIN QUERY PLAN ' + activity._LIVE, (activity.now_ms(),))]
        assert any('SEARCH active_dialogues USING INDEX active_dialogues_expiry' in step for step in plan)
    sessions.append_history(target, [HistoryFact(HistoryKind.PROGRESS, created_at_ms=activity.now_ms()) for _ in range(100)])
    assert len(events) == 1 and snapshot(sessions)['revision'] == 1


def test_offline_activity_and_private_metadata_transitions(tmp_path):
    sessions = SessionManager(tmp_path)
    item = Session(key='websocket:offline')
    item.add_message('user', 'offline')
    sessions.save(item)
    row, = snapshot(sessions)['rows']
    assert row['active_until_ms'] >= int(datetime.now().timestamp() * 1000) + activity.INTERACTION_MS - 1000
    sessions._store.update_metadata(item.key, {'webui_recovery': {'status': 'awaiting_user', 'recovery_id': 'r'}})
    assert snapshot(sessions)['rows'][0]['recovery']
    sessions._store.update_metadata(item.key, {'session_type': 'private'})
    assert snapshot(sessions)['rows'] == [] and not patch(sessions, item.key, viewed=True)
