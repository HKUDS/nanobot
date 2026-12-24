import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from unittest.mock import patch

import pytest

from nanobot.bus.events import INBOUND_META_TURN_ID, InboundMessage
from nanobot.session import sqlite_store
from nanobot.session.agent_tasks import AgentTask, TaskStep, UserQuestion
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import Session, SessionManager
from nanobot.session.state import SessionState


@pytest.fixture
async def state(tmp_path):
    state = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions").state
    try:
        yield state
    finally:
        await state.aclose()


async def _task(state: SessionState) -> AgentTask:
    source = await state.get_header("telegram:source")
    work = await state.get_header("websocket:work")
    return AgentTask(
        task_id="t1", agent_id="bot", source_key=source.key, source_generation=source.generation,
        session_key=work.key, session_generation=work.generation, title="Review #7508",
        status="active", run_id="r1",
    )


async def test_tasks_survive_reopen_and_recover_independently_of_chat(state, tmp_path):
    task = await _task(state)
    finished = replace(task, task_id="t2", run_id="r2", ref="#7508", status="completed", result="通过")
    assert await state.save_agent_task(finished)
    assert await state.save_agent_task(task)
    await state.aclose()

    reopened = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions").state
    try:
        active, done = await reopened.agent_tasks()
        assert replace(done, updated_at="") == finished
        assert replace(active, updated_at="") == task
        assert datetime.fromisoformat(active.updated_at) >= datetime.fromisoformat(done.updated_at)
        for key in (task.source_key, task.session_key):
            session = await reopened.read(key)
            assert session.metadata == {} and session.messages == []
        await reopened.interrupt_agent_tasks()
        interrupted, unchanged = await reopened.agent_tasks()
        assert unchanged == done
        assert interrupted == replace(task, status="interrupted", updated_at=interrupted.updated_at)
        await reopened.interrupt_agent_tasks()
        assert await reopened.agent_tasks() == [interrupted, done]
    finally:
        await reopened.aclose()


async def test_plan_and_artifacts_survive_question_and_reopen(state, tmp_path):
    task = await _task(state)
    other = replace(task, task_id="other", run_id="other-run")
    assert await state.save_agent_task(task)
    assert await state.save_agent_task(other)
    plan = (TaskStep("调研", "active"), TaskStep("比较", "pending"))
    for current, title in ((replace(task, steps=plan), "初稿"), (other, "另一份"), (task, "修改版")):
        assert await state.save_agent_task(
            current, expected_run_id=current.run_id, expected_status="active", artifact=(title, title + "全文"),
        )
    assert await state.save_agent_task(
        replace(task, status="waiting_user", question=UserQuestion("预算？")),
        expected_run_id=task.run_id, expected_status="active",
    )
    await state.aclose()

    reopened = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions").state
    try:
        await reopened.interrupt_agent_tasks()
        waiting, = await reopened.agent_tasks(status="waiting_user")
        assert waiting.steps == plan and waiting.question == UserQuestion("预算？")
        latest, first = await reopened.agent_artifacts(task.task_id)
        assert latest.content == "修改版全文" and first.content == "初稿全文"
        assert datetime.fromisoformat(latest.created_at) >= datetime.fromisoformat(first.created_at)
        assert await reopened.agent_artifacts(task.task_id, artifact_id=first.artifact_id) == [first]
        assert await reopened.agent_artifacts(other.task_id, artifact_id=first.artifact_id) == []
        summaries = await reopened.agent_artifact_summaries([task.task_id, other.task_id, task.task_id, "empty"])
        assert summaries[task.task_id] == [replace(a, content="") for a in (latest, first)]
        assert await reopened.agent_artifacts(task.task_id, include_content=False) == summaries[task.task_id]
        assert [a.title for a in summaries[other.task_id]] == ["另一份"]
        assert summaries["empty"] == []
    finally:
        await reopened.aclose()


async def test_unbounded_query_includes_all_open_tasks(state):
    task = await _task(state)
    for i in range(130):
        current = replace(task, task_id=str(i), run_id=str(i))
        if i < 101:
            current = replace(current, status="waiting_user", question=UserQuestion("Which?"))
        assert await state.save_agent_task(current)
    assert len(await state.agent_tasks(status="waiting_user", limit=None)) == 101
    assert len(await state.agent_tasks(status="active", limit=None)) == 29


async def test_task_filters_apply_before_limit_and_updates_reorder(state):
    first = await _task(state)
    other = await state.get_header("websocket:other")
    second = replace(first, task_id="t2", agent_id="other", status="blocked", run_id="r2",
                     session_key=other.key, session_generation=other.generation)
    with patch("nanobot.session.agent_tasks.datetime") as clock:
        clock.now.side_effect = [datetime(2020, 1, day, tzinfo=UTC) for day in (1, 2)]
        assert await state.save_agent_task(first)
        assert await state.save_agent_task(second)
    assert (await state.agent_tasks(limit=1))[0].task_id == second.task_id
    for name in ("source_key", "source_generation", "task_id", "agent_id", "session_key", "status"):
        assert await state.agent_tasks(**{name: "missing"}) == []
    assert (await state.agent_tasks(session_key=first.session_key, limit=1))[0].task_id == first.task_id
    assert await state.agent_tasks(agent_id=first.agent_id, status="blocked") == []
    assert await state.agent_tasks(limit=0) == []
    assert await state.save_agent_task(replace(first, status="failed", updated_at="old"), expected_run_id="r1")
    newest, older = await state.agent_tasks(source_key=first.source_key, source_generation=first.source_generation)
    assert newest.status == "failed"
    assert datetime.fromisoformat(newest.updated_at) > datetime.fromisoformat(older.updated_at)


async def test_task_run_compare_and_swap_rejects_duplicates_and_stale_results(state):
    task = await _task(state)
    assert not await state.save_agent_task(task, expected_run_id=task.run_id)
    assert not await state.save_agent_task(replace(task, status="unknown"))
    assert await state.save_agent_task(task)
    assert not await state.save_agent_task(replace(task, result="duplicate"))
    next_runs = [replace(task, run_id=run) for run in ("r2", "r3")]
    saved = await asyncio.gather(*(
        state.save_agent_task(candidate, expected_run_id="r1") for candidate in next_runs
    ))
    assert saved.count(True) == 1
    assert not await state.save_agent_task(replace(task, status="completed", result="stale"), expected_run_id="r1")
    current = next_runs[saved.index(True)]
    assert await state.save_agent_task(replace(current, status="cancelled"), expected_run_id=current.run_id)
    stored, = await state.agent_tasks()
    assert replace(stored, updated_at="") == replace(current, status="cancelled")


async def test_plan_and_artifact_require_a_current_active_run(state):
    task = await _task(state)
    assert await state.save_agent_task(task)
    next_run = replace(task, run_id="r2")
    assert await state.save_agent_task(next_run, expected_run_id=task.run_id)

    async def publish(current: AgentTask) -> bool:
        return await state.save_agent_task(
            replace(current, steps=(TaskStep("review", "done"),)), expected_run_id=current.run_id,
            expected_status="active", artifact=("title", "content"),
        )

    assert not await publish(task)
    assert not await publish(replace(next_run, session_generation="stale"))
    assert not await publish(replace(next_run, source_generation="stale"))
    assert await state.agent_artifacts(task.task_id) == []
    assert not (await state.agent_tasks())[0].steps
    assert await publish(next_run)
    await state.interrupt_agent_tasks()
    assert not await publish(next_run)
    saved, = await state.agent_artifacts(task.task_id)
    assert saved.run_id == next_run.run_id
    await state.reset(task.session_key)
    assert await state.agent_artifacts(task.task_id) == [saved]
    await state.reset(task.source_key)
    assert await state.agent_artifacts(task.task_id) == []


async def test_question_claim_compares_both_run_and_status(state):
    task = await _task(state)
    assert await state.save_agent_task(task)
    waiting = replace(task, status="waiting_user", question=UserQuestion("预算？", ("300", "329")))
    assert await state.save_agent_task(waiting, expected_run_id="r1", expected_status="active")
    # Neither a normal follow-up nor a duplicate completion can consume the pending question.
    assert not await state.save_agent_task(replace(task, run_id="bypass"), expected_run_id="r1")
    assert not await state.save_agent_task(waiting, expected_run_id="r1", expected_status="active")
    claims = await asyncio.gather(*(
        state.save_agent_task(replace(task, run_id=run), expected_run_id="r1", expected_status="waiting_user")
        for run in ("r2", "r3")
    ))
    assert claims.count(True) == 1
    current, = await state.agent_tasks()
    assert current.question is None and current.run_id != "r1"
    assert await state.save_agent_task(replace(waiting, run_id=current.run_id), expected_run_id=current.run_id)
    assert await state.cancel_agent_questions(task.source_key, "stale") == 0
    assert await state.cancel_agent_questions(task.source_key, task.source_generation) == 1
    assert not await state.save_agent_task(
        replace(task, run_id="late"), expected_run_id=current.run_id, expected_status="waiting_user",
    )
    cancelled, = await state.agent_tasks()
    assert cancelled.status == "cancelled" and cancelled.question is None


async def test_work_replacement_invalidates_waiting_question(state):
    task = await _task(state)
    assert await state.save_agent_task(replace(task, status="waiting_user", question=UserQuestion("Which?")))
    await state.reset(task.session_key)
    retired, = await state.agent_tasks()
    assert retired.status == "interrupted" and retired.question is None


async def test_both_endpoints_must_be_current_and_persistent(state):
    task = await _task(state)
    temporary = await state.register_transient("websocket:temporary")
    for invalid in (
        replace(task, source_generation="old"), replace(task, session_generation="old"),
        replace(task, source_key=temporary.key, source_generation=temporary.generation),
        replace(task, session_key=temporary.key, session_generation=temporary.generation),
    ):
        assert not await state.save_agent_task(invalid)
    await state.discard(temporary.key)
    assert await state.read_header(temporary.key) is None
    assert await state.agent_tasks() == []


@pytest.mark.parametrize("reset", [False, True])
async def test_source_replacement_forgets_tasks_and_rejects_late_writes(state, reset):
    task = await _task(state)
    assert await state.save_agent_task(task)
    if reset:
        await state.reset(task.source_key)
    else:
        assert await state.delete(task.source_key)
    assert await state.agent_tasks() == []
    assert not await state.save_agent_task(task, expected_run_id="r1")
    replacement = await state.get_header(task.source_key)
    assert replacement.generation != task.source_generation
    assert not await state.save_agent_task(task)
    assert await state.agent_tasks(session_key=task.session_key) == []


async def test_edit_retires_tasks_on_both_sides_of_the_replaced_generation(state):
    task = await _task(state)
    other = await state.get_header("websocket:other")
    delegated = replace(task, task_id="t2", source_key=task.session_key, source_generation=task.session_generation,
                        session_key=other.key, session_generation=other.generation)
    assert await state.save_agent_task(task)
    assert await state.save_agent_task(delegated)
    await state.import_messages(task.session_key, [{"role": "user", "content": "original"}])
    message = InboundMessage(channel="websocket", chat_id="work", sender_id="user", content="edited",
                             metadata={INBOUND_META_TURN_ID: "edit"})
    edited = await state.replace_input(
        task.session_key, "original", message,
        lambda *_: (0, 0, 0, HistoryFact(HistoryKind.INPUT, {"text": message.content})),
    )
    assert edited.generation != task.session_generation
    assert await state.agent_tasks(session_key=edited.key) == []
    interrupted, = await state.agent_tasks()
    assert interrupted.task_id == task.task_id and interrupted.status == "interrupted"


async def test_deleted_work_interrupts_task_without_exposing_it_to_reused_key(state):
    task = await _task(state)
    assert await state.save_agent_task(task)
    assert await state.delete(task.session_key)
    interrupted, = await state.agent_tasks(source_key=task.source_key, status="interrupted")
    assert interrupted.task_id == task.task_id and interrupted.session_generation == task.session_generation
    assert not await state.save_agent_task(replace(task, status="completed"), expected_run_id=task.run_id)
    assert await state.read_header(task.session_key) is None
    new_work = await state.get_header(task.session_key)
    rebound = replace(task, session_generation=new_work.generation)
    assert not await state.save_agent_task(rebound, expected_run_id=task.run_id)
    assert await state.agent_tasks(session_key=new_work.key) == []
    assert await state.agent_tasks(source_key=task.source_key) == [interrupted]


async def test_work_fork_and_reset_do_not_inherit_task_id(state):
    task = await _task(state)
    assert await state.save_agent_task(task)
    await state.update_metadata(task.session_key, {"agent_task_id": task.task_id})
    fork = await state.fork(task.session_key, "websocket:fork", 0)
    assert "agent_task_id" not in fork.metadata
    assert await state.agent_tasks(session_key=fork.key) == []
    assert (await state.agent_tasks(session_key=task.session_key))[0].status == "active"
    await state.reset(task.session_key)
    assert "agent_task_id" not in (await state.read_header(task.session_key)).metadata
    assert await state.agent_tasks(session_key=task.session_key) == []
    assert (await state.agent_tasks(task_id=task.task_id))[0].status == "interrupted"


async def test_upgrade_v9_keeps_receipt_without_inventing_full_answer(tmp_path, monkeypatch):
    store = sqlite_store.SqliteSessionStore(tmp_path)
    with monkeypatch.context() as patch:
        patch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", sqlite_store._SCHEMA_MIGRATIONS[:9])
        store.initialize()
        with store.transaction() as db:
            db.execute("""INSERT INTO agent_tasks VALUES (
                't1', 'bot', 'source', 's1', 'work', 'w1', 'title', 'completed', 'r1', '', 'preview…', '2026-01-01', NULL
            )""")
    store.initialize()
    state = SessionState(store)
    try:
        task, = await state.agent_tasks()
        assert not task.steps and task.result == "preview…"
        assert await state.agent_artifacts(task.task_id) == []
    finally:
        await state.aclose()


async def test_upgrade_and_import_do_not_transfer_tasks_to_remapped_chats(state, tmp_path, monkeypatch):
    source = sqlite_store.SqliteSessionStore(tmp_path)
    with monkeypatch.context() as patch:
        patch.setattr(sqlite_store, "_SCHEMA_MIGRATIONS", sqlite_store._SCHEMA_MIGRATIONS[:7])
        source.initialize()
        original = Session(key="telegram:source")
        original.add_message("user", "original")
        source.save(original)
    source.initialize()
    upgraded = SessionState(source)
    try:
        task = await _task(upgraded)
        assert task.source_generation == original.generation
        assert await upgraded.save_agent_task(task)
    finally:
        await upgraded.aclose()
    assert len(source.inspect_import()) == 2
    assert await state.import_conversations(source, {original.key: "websocket:import"}, history_projection=lambda _: []) == 1
    imported = await state.read("websocket:import")
    assert imported.generation != original.generation and imported.messages == original.messages
    assert await state.agent_tasks() == []
