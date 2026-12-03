import sqlite3
from datetime import datetime, timedelta

import pytest

from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import Session
from nanobot.session.sqlite_store import SqliteSessionStore
from nanobot.webui.transcript import build_webui_thread_response


def test_cold_history_survives_reopen_search_fork_and_continue(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize(tmp_path / 'workspace')
    key = 'websocket:cold'
    question = 'a searchable question ' * 200
    answer = '一段带有 Unicode 的回答。' * 500
    session = Session(key=key)
    session.add_message('user', question)
    session.add_message('assistant', answer)
    store.save(session)
    facts = [
        HistoryFact(HistoryKind.INPUT, {'text': question, 'input_id': 'first'}, 'turn', 'user', 1, 1000),
        HistoryFact(HistoryKind.ANSWER, {'text': answer}, 'turn', 'answer', 2, 1001),
        HistoryFact(HistoryKind.COMPLETION, {}, 'turn', 'complete', 3, 1002),
    ]
    store.append_history(key, facts, expected_generation=session.generation)

    def page(repository):
        return repository.project_history(key, lambda history: build_webui_thread_response(key, history=history))

    before = page(store)
    assert before and before['events']
    cutoff = datetime.now().isoformat()
    store.set_archived([key], True)
    assert key not in store.archive_candidates(cutoff)
    cutoff = (datetime.now() + timedelta(seconds=30)).isoformat()
    assert key in store.archive_candidates(cutoff)
    assert store.compress_archived(key, cutoff)
    assert key not in store.archive_candidates(cutoff)

    reopened = SqliteSessionStore(tmp_path)
    reopened.initialize(tmp_path / 'workspace')
    assert page(reopened) == before
    assert reopened.load(key).messages == session.messages
    assert reopened.project_session_messages(key, lambda _, rows: [row['content'] for _, row in rows]) == [answer, question]
    assert reopened.project_history(key, lambda history: list(history.inputs_by_id('first')))[0][2] == facts[0]
    fork = Session(key='websocket:fork')
    reopened.save(fork)
    assert reopened.copy_history_prefix(key, fork, before_input=1)
    assert reopened.project_history(fork.key, lambda history: history.all_facts())[:-1] == facts

    reopened.set_archived([key], False)
    assert not reopened.compress_archived(key, cutoff)
    loaded = reopened.load(key)
    loaded.add_message('user', 'continue')
    reopened.save(loaded, message_start=2)
    assert reopened.load(key).messages == [*session.messages, loaded.messages[-1]]
    reopened.append_history(key, [facts[0]], expected_generation=session.generation)
    assert reopened.project_history(key, lambda history: history.all_facts()) == facts


def test_child_requires_finished_task_and_still_archived_parent(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize(tmp_path / 'workspace')
    parent = Session(key='websocket:parent')
    store.save(parent)
    child = Session(key='subagent:worker', metadata={
        'session_type': 'subagent', 'parent_session_key': parent.key,
        'subagent_task': {'state': 'running', 'origin_turn_id': 'turn'},
    })
    child.add_message('user', 'do some work ' * 800)
    store.save(child)
    cutoff = (datetime.now() + timedelta(minutes=1)).isoformat()
    store.set_archived([parent.key], True)
    assert child.key not in store.archive_candidates(cutoff)
    child.metadata['subagent_task'].update(state='done', completed_at=1000.0)
    store.save(child)
    assert child.key in store.archive_candidates(cutoff)

    # An undo can arrive after discovery but before the worker reaches this child.
    store.set_archived([parent.key], False)
    assert not store.compress_archived(child.key, cutoff)
    store.set_archived([parent.key], True)
    assert store.compress_archived(child.key, cutoff)
    assert store.load(child.key).messages == child.messages
    assert store.list_subagent_session_metadata(parent.key, turn_ids=['turn'])[0]['metadata'] == child.metadata


def test_interrupted_archive_unit_leaves_history_intact_and_retries(tmp_path):
    store = SqliteSessionStore(tmp_path)
    store.initialize(tmp_path / 'workspace')
    session = Session(key='websocket:retry')
    session.add_message('user', 'compressible ' * 1000)
    store.save(session)
    store.set_archived([session.key], True)
    cutoff = (datetime.now() + timedelta(minutes=1)).isoformat()
    with store.transaction() as db:
        db.execute("""CREATE TRIGGER abort_archive BEFORE INSERT ON archive_progress
                      BEGIN SELECT RAISE(ABORT, 'interrupt'); END""")
    with pytest.raises(sqlite3.IntegrityError, match='interrupt'):
        store.compress_archived(session.key, cutoff)
    assert store.load(session.key).messages == session.messages
    with store.transaction() as db:
        assert db.execute('SELECT typeof(record) FROM messages').fetchone()[0] == 'text'
        db.execute('DROP TRIGGER abort_archive')
    assert store.compress_archived(session.key, cutoff)
    with store.transaction(write=False) as db:
        assert db.execute('SELECT typeof(record) FROM messages').fetchone()[0] == 'blob'
    assert store.load(session.key).messages == session.messages
