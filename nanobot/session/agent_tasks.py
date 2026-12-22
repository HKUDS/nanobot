"""SQLite records for delegated assignments, keyed by task and pinned to both session generations."""

import sqlite3
from dataclasses import asdict, dataclass, fields
from datetime import UTC, datetime


@dataclass(frozen=True, slots=True)
class AgentTask:
    task_id: str
    agent_id: str
    source_key: str
    source_generation: str
    session_key: str
    session_generation: str
    title: str
    status: str
    run_id: str
    ref: str = ""
    result: str = ""
    updated_at: str = ""


_COLUMNS = ", ".join(field.name for field in fields(AgentTask))
_VALUES = ", ".join(f":{field.name}" for field in fields(AgentTask))
_FILTERS = ("source_key", "source_generation", "agent_id", "task_id", "session_key", "status")


def migrate_v8(db: sqlite3.Connection) -> None:
    db.execute("""CREATE TABLE agent_tasks (
        task_id TEXT NOT NULL PRIMARY KEY, agent_id TEXT NOT NULL,
        source_key TEXT NOT NULL, source_generation TEXT NOT NULL,
        session_key TEXT NOT NULL, session_generation TEXT NOT NULL,
        title TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT NOT NULL,
        ref TEXT NOT NULL, result TEXT NOT NULL, updated_at TEXT NOT NULL
    )""")
    db.execute("CREATE INDEX agent_tasks_updated ON agent_tasks(updated_at DESC)")
    for column in ("source_key", "session_key", "agent_id"):
        db.execute(f"CREATE INDEX agent_tasks_{column} ON agent_tasks({column}, updated_at DESC)")


def statuses(db: sqlite3.Connection) -> dict[str, str]:
    return dict(db.execute("SELECT task_id, status FROM agent_tasks"))


def query(db: sqlite3.Connection, *, limit: int, **filters: str | None) -> list[AgentTask]:
    conditions = [f"{name}=:{name}" for name in _FILTERS if filters.get(name) is not None]
    if filters.get("session_key") is not None:
        # A source can still see an interrupted task, but a reused work key cannot inherit it.
        conditions.append("session_generation=(SELECT generation FROM sessions WHERE key=:session_key)")
    where = " WHERE " + " AND ".join(conditions) if conditions else ""
    rows = db.execute(
        f"SELECT {_COLUMNS} FROM agent_tasks{where} ORDER BY updated_at DESC, rowid DESC LIMIT :limit",
        {**filters, "limit": max(0, limit)},
    )
    return [AgentTask(*row) for row in rows]


def save(db: sqlite3.Connection, task: AgentTask, expected_run_id: str | None) -> bool:
    if task.status not in ("active", "completed", "blocked", "failed", "cancelled", "interrupted"):
        return False
    for key, generation in ((task.source_key, task.source_generation), (task.session_key, task.session_generation)):
        if not db.execute("SELECT 1 FROM sessions WHERE key=? AND generation=?", (key, generation)).fetchone():
            return False
    values = asdict(task)
    values["updated_at"] = datetime.now(UTC).isoformat()
    if expected_run_id is None:
        return db.execute(
            f"INSERT INTO agent_tasks ({_COLUMNS}) VALUES ({_VALUES}) ON CONFLICT(task_id) DO NOTHING",
            values,
        ).rowcount == 1
    return db.execute("""
        UPDATE agent_tasks SET title=:title, status=:status, run_id=:run_id, ref=:ref,
            result=:result, updated_at=:updated_at
        WHERE task_id=:task_id AND run_id=:expected AND agent_id=:agent_id
            AND source_key=:source_key AND source_generation=:source_generation
            AND session_key=:session_key AND session_generation=:session_generation
    """, {**values, "expected": expected_run_id}).rowcount == 1


def interrupt(db: sqlite3.Connection, *, session_key: str | None = None) -> None:
    condition = " AND session_key=:key" if session_key is not None else ""
    db.execute(
        "UPDATE agent_tasks SET status='interrupted', updated_at=:now WHERE status='active'" + condition,
        {"now": datetime.now(UTC).isoformat(), "key": session_key},
    )


def retire_session(db: sqlite3.Connection, key: str) -> None:
    """Remove tasks owned by the retired generation, but keep receipts for other sources."""
    db.execute("DELETE FROM agent_tasks WHERE source_key=?", (key,))
    interrupt(db, session_key=key)
