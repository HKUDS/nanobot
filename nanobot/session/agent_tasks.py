"""SQLite records for delegated assignments, keyed by task and pinned to both session generations."""

import json
import sqlite3
from dataclasses import asdict, dataclass, fields
from datetime import UTC, datetime
from uuid import uuid4

STEP_STATUSES = ("pending", "active", "done")


@dataclass(frozen=True, slots=True)
class UserQuestion:
    text: str
    options: tuple[str, ...] = ()

    def render(self) -> str:
        return "\n".join([self.text, *(f"#{i} {option}" for i, option in enumerate(self.options, 1))])


@dataclass(frozen=True, slots=True)
class TaskStep:
    text: str
    status: str


@dataclass(frozen=True, slots=True)
class AgentArtifact:
    artifact_id: str
    task_id: str
    run_id: str
    title: str
    content: str
    created_at: str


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
    question: UserQuestion | None = None
    steps: tuple[TaskStep, ...] = ()

    @property
    def question_id(self) -> str:
        # A run can end with at most one question. Never reuse the stable task ID for replies.
        return self.run_id.removeprefix("agent:")


_COLUMNS = ", ".join(field.name for field in fields(AgentTask))
_VALUES = ", ".join(f":{field.name}" for field in fields(AgentTask))
_FILTERS = ("source_key", "source_generation", "agent_id", "task_id", "session_key", "status", "run_id")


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


def migrate_v9(db: sqlite3.Connection) -> None:
    db.execute("ALTER TABLE agent_tasks ADD COLUMN question TEXT")


def migrate_v10(db: sqlite3.Connection) -> None:
    db.execute("ALTER TABLE agent_tasks ADD COLUMN steps TEXT")
    db.execute("""CREATE TABLE agent_artifacts (
        artifact_id TEXT NOT NULL PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES agent_tasks(task_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, content TEXT NOT NULL
    )""")
    db.execute("CREATE INDEX agent_artifacts_task ON agent_artifacts(task_id, created_at)")


def statuses(db: sqlite3.Connection) -> dict[str, str]:
    return dict(db.execute("SELECT task_id, status FROM agent_tasks"))


def query(db: sqlite3.Connection, *, limit: int | None, **filters: str | None) -> list[AgentTask]:
    conditions = [f"{name}=:{name}" for name in _FILTERS if filters.get(name) is not None]
    if filters.get("session_key") is not None:
        # A source can still see an interrupted task, but a reused work key cannot inherit it.
        conditions.append("session_generation=(SELECT generation FROM sessions WHERE key=:session_key)")
    where = " WHERE " + " AND ".join(conditions) if conditions else ""
    rows = db.execute(
        f"SELECT {_COLUMNS} FROM agent_tasks{where} ORDER BY updated_at DESC, rowid DESC LIMIT :limit",
        {**filters, "limit": -1 if limit is None else max(0, limit)},
    )
    tasks: list[AgentTask] = []
    for *values, raw_question, raw_steps in rows:
        question = None
        if raw_question is not None:
            payload = json.loads(raw_question)
            question = UserQuestion(payload["text"], tuple(payload["options"]))
        steps = tuple(TaskStep(**step) for step in json.loads(raw_steps)) if raw_steps else ()
        tasks.append(AgentTask(*values, question=question, steps=steps))
    return tasks


def artifacts(
    db: sqlite3.Connection, task_ids: list[str], *, include_content: bool, artifact_id: str | None = None,
) -> list[AgentArtifact]:
    content = "content" if include_content else "''"
    match = "AND artifact_id=:artifact_id" if artifact_id is not None else ""
    rows = db.execute(f"""
        SELECT artifact_id, task_id, run_id, title, {content}, created_at FROM agent_artifacts
        WHERE task_id IN (SELECT value FROM json_each(:ids)) {match}
        ORDER BY created_at DESC, rowid DESC
    """, {"ids": json.dumps(task_ids), "artifact_id": artifact_id})
    return [AgentArtifact(*row) for row in rows]


def save(
    db: sqlite3.Connection, task: AgentTask, expected_run_id: str | None, expected_status: str | None,
    artifact: tuple[str, str] | None = None,
) -> bool:
    if task.status not in ("active", "completed", "blocked", "failed", "cancelled", "interrupted", "waiting_user"):
        return False
    if (task.status == "waiting_user") != (task.question is not None):
        return False
    if any(not step.text.strip() or step.status not in STEP_STATUSES for step in task.steps):
        return False
    if artifact is not None and (
        expected_run_id != task.run_id or expected_status != "active" or task.status not in ("active", "completed")
    ):
        return False
    for key, generation in ((task.source_key, task.source_generation), (task.session_key, task.session_generation)):
        if not db.execute("SELECT 1 FROM sessions WHERE key=? AND generation=?", (key, generation)).fetchone():
            return False
    values = asdict(task)
    if task.question:
        values["question"] = json.dumps(values["question"], ensure_ascii=False)
    # Lifecycle transitions and artifact-only updates leave the last published plan intact.
    values["steps"] = json.dumps(values["steps"], ensure_ascii=False) if task.steps else None
    values["updated_at"] = datetime.now(UTC).isoformat()
    if expected_run_id is None:
        return db.execute(
            f"INSERT INTO agent_tasks ({_COLUMNS}) VALUES ({_VALUES}) ON CONFLICT(task_id) DO NOTHING",
            values,
        ).rowcount == 1
    saved = db.execute("""
        UPDATE agent_tasks SET title=:title, status=:status, run_id=:run_id, ref=:ref,
            result=:result, updated_at=:updated_at, question=:question, steps=COALESCE(:steps, steps)
        WHERE task_id=:task_id AND run_id=:expected AND agent_id=:agent_id
            AND (status=:expected_status OR (:expected_status IS NULL AND status<>'waiting_user'))
            AND source_key=:source_key AND source_generation=:source_generation
            AND session_key=:session_key AND session_generation=:session_generation
    """, {**values, "expected": expected_run_id, "expected_status": expected_status}).rowcount == 1
    if saved and artifact is not None:
        title, content = artifact
        db.execute("""
            INSERT INTO agent_artifacts (artifact_id, task_id, run_id, title, content, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (uuid4().hex, task.task_id, task.run_id, title, content, values["updated_at"]))
    return saved


def cancel_questions(db: sqlite3.Connection, key: str, generation: str) -> int:
    return db.execute("""
        UPDATE agent_tasks SET status='cancelled', question=NULL, updated_at=:now
        WHERE status='waiting_user' AND (
            (source_key=:key AND source_generation=:generation) OR
            (session_key=:key AND session_generation=:generation)
        )
    """, {"now": datetime.now(UTC).isoformat(), "key": key, "generation": generation}).rowcount


def interrupt(db: sqlite3.Connection, *, session_key: str | None = None) -> None:
    # Restart interrupts live runs only. Retiring the work context also invalidates its question.
    condition = "status='active'" if session_key is None else "status IN ('active','waiting_user') AND session_key=:key"
    db.execute(
        "UPDATE agent_tasks SET status='interrupted', question=NULL, updated_at=:now WHERE " + condition,
        {"now": datetime.now(UTC).isoformat(), "key": session_key},
    )


def retire_session(db: sqlite3.Connection, key: str) -> None:
    """Remove tasks owned by the retired generation, but keep receipts for other sources."""
    db.execute("DELETE FROM agent_tasks WHERE source_key=?", (key,))
    interrupt(db, session_key=key)
