"""One user-visible outcome per assignment, independent of the work chat's lifetime."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import replace
from uuid import uuid4

from loguru import logger

from nanobot.agent.named_agents.profiles import AgentRegistry
from nanobot.agent.named_agents.sessions import is_remote, work_link
from nanobot.bus.events import INBOUND_META_TURN_ID, InboundMessage
from nanobot.session.agent_tasks import AgentTask, TaskStep, UserQuestion
from nanobot.session.manager import Session, SessionManager


class AgentTasks:
    def __init__(
        self, sessions: SessionManager, registry: AgentRegistry,
        enqueue: Callable[[InboundMessage], Awaitable[None]], cancel: Callable[[str], Awaitable[int]], limit: int,
    ) -> None:
        self._state = sessions.state
        self._registry = registry
        self._enqueue = enqueue
        self._cancel = cancel
        # Only live assignments own cancellation. Opening the transcript later does not reacquire it.
        self._active: dict[str, AgentTask] = {}
        self._limit = limit

    def is_active(self, key: str) -> bool:
        return key in self._active

    def owns(self, task: AgentTask) -> bool:
        active = self._active.get(task.session_key)
        return (active is not None and active.task_id == task.task_id and active.run_id == task.run_id
                and active.source_generation == task.source_generation
                and active.session_generation == task.session_generation)

    def current(self, msg: InboundMessage) -> AgentTask | None:
        task = self._active.get(msg.session_key)
        if (msg.sender_id == "agent" and task and task.run_id == msg.metadata.get(INBOUND_META_TURN_ID)
                and task.session_generation == msg.session_generation):
            return task
        return None

    def check_capacity(self, source_key: str, session_key: str) -> None:
        if self._limit > 0 and not self.is_active(session_key):
            if sum(t.source_key == source_key for t in self._active.values()) >= self._limit:
                raise ValueError("Too many active delegated sessions")

    async def snapshot(self, key: str, generation: str, names: dict[str, str]) -> list[dict[str, str]]:
        recent = await self._state.agent_tasks(source_key=key, source_generation=generation, limit=24)
        current = [t for t in self._active.values() if t.source_key == key and t.source_generation == generation]
        tasks = {t.task_id: t for t in [*current, *recent]}
        return [
            {"task_id": t.task_id, "owner": names[t.agent_id], "goal": t.title, "status": t.status,
             "result": t.result[:240], "ref": t.ref[:120]}
            for t in tasks.values() if t.agent_id in names
        ][:24]

    async def lookup(self, source: Session, task_id: str) -> AgentTask:
        tasks = await self._state.agent_tasks(
            source_key=source.key, source_generation=source.generation, task_id=task_id,
        )
        if not tasks:
            raise ValueError("No accessible task matches this request")
        return tasks[0]

    async def waiting(self, source: Session, question_id: str = "") -> list[AgentTask]:
        return await self._state.agent_tasks(
            source_key=source.key, source_generation=source.generation, status="waiting_user",
            run_id=f"agent:{question_id}" if question_id else None, limit=None,
        )

    async def start(
        self, source: Session, target: Session, text: str, media: list[str] | None, *, answer_to: AgentTask | None = None,
    ) -> AgentTask:
        meta = target.metadata
        task_id = meta.get("agent_task_id")
        if not task_id:  # A work chat created before task records were introduced.
            task_id = uuid4().hex
            await self._state.update_metadata(
                target.key, {"agent_task_id": task_id}, expected_generation=target.generation,
            )
        previous = [answer_to] if answer_to else await self._state.agent_tasks(task_id=task_id)
        if not answer_to and previous and previous[0].status == "waiting_user":
            raise ValueError("Use /answer in the assigning chat to reply to the current question.")
        task = AgentTask(
            task_id=task_id, agent_id=meta["agent_id"], source_key=source.key, source_generation=source.generation,
            session_key=target.key, session_generation=target.generation, ref=meta.get("agent_ref", ""),
            title=previous[0].title if previous else text.splitlines()[0][:160],
            status="active", run_id=f"agent:{uuid4().hex}",
        )
        expected = previous[0].run_id if previous else None
        if not await self._state.save_agent_task(
            task, expected_run_id=expected, expected_status="waiting_user" if answer_to else None,
        ):
            raise ValueError("Task or conversation changed. Check the current status before retrying.")
        self._active[target.key] = task
        msg = InboundMessage(
            channel="websocket", chat_id=target.key.split(":", 1)[1], sender_id="agent",
            content=text, media=media or [], session_generation=target.generation, require_existing_session=True,
            metadata={INBOUND_META_TURN_ID: task.run_id},
        )
        try:
            await self._enqueue(msg)
        except BaseException:
            await self.finish(msg, "failed", notify=False)
            raise
        return task

    async def stop(self, source: Session, key: str) -> bool:
        task = self._active.get(key)
        if task and (task.source_key, task.source_generation) == (source.key, source.generation):
            return bool(await self._cancel(key))
        pending = await self._state.agent_tasks(
            source_key=source.key, source_generation=source.generation, session_key=key, status="waiting_user",
        )
        if not pending:
            return False
        return await self._state.save_agent_task(
            replace(pending[0], status="cancelled", question=None),
            expected_run_id=pending[0].run_id, expected_status="waiting_user",
        )

    async def cancel_by_parent(self, key: str, generation: str | None) -> int:
        count = 0
        for task in tuple(self._active.values()):
            if task.source_key == key and self._active.get(task.session_key) is task:
                count += await self._cancel(task.session_key)
        if generation:
            count += await self._state.cancel_agent_questions(key, generation)
        return count

    async def update(
        self, msg: InboundMessage, steps: tuple[TaskStep, ...], artifact: tuple[str, str] | None,
    ) -> bool:
        task = self.current(msg)
        if not task:
            return False
        return await self._state.save_agent_task(
            replace(task, steps=steps), expected_run_id=task.run_id, expected_status="active", artifact=artifact,
        )

    async def finish(
        self, msg: InboundMessage, status: str, result: str | None = None, *, notify: bool = True,
        question: UserQuestion | None = None,
    ) -> None:
        task = self.current(msg)
        if not task:
            return  # A queued correction superseded this turn. Only the last answer goes back.
        text = result or ""
        if status == "completed" and not text.strip():
            status = "failed"
        preview = text[:1800] + "…" if len(text) > 1800 else text
        try:
            outcome = replace(task, status=status, result="" if question else preview, question=question)
            saved = await self._state.save_agent_task(
                outcome, expected_run_id=task.run_id, expected_status="active",
                artifact=(task.title, text) if status == "completed" else None,
            )
            if saved and notify and self._active.get(task.session_key) is task and status != "cancelled":
                await self._deliver(outcome)
        except Exception:
            logger.exception("Could not finish agent assignment {}", task.task_id)
        finally:
            if self._active.get(task.session_key) is task:
                del self._active[task.session_key]

    @staticmethod
    def format_question(task: AgentTask) -> str:
        assert task.question
        command = f"/answer {task.question_id}"
        choice = f"`{command} #1` or " if task.question.options else ""
        return f"{task.question.render()}\n\nReply with {choice}`{command} <text>`"

    async def _deliver(self, task: AgentTask) -> None:
        source = await self._state.read_header(task.source_key)
        if source is None or source.generation != task.source_generation:
            return
        remote = is_remote(source.key, source.metadata)
        profile = self._registry.get(task.agent_id)
        if profile.archived or (remote and not profile.allow_remote):
            return
        label = f"@{profile.name}"
        if not remote:
            label = f"[{label}]({work_link(task.session_key)})"
        if task.question and not remote and source.metadata.get("webui"):
            # The question card owns the choices. Keep a readable record after it closes.
            text = task.question.text
        else:
            if task.status != "completed":
                label += f" ({task.status})"
            text = self.format_question(task) if task.question else task.result
        await self._enqueue(InboundMessage(
            channel="system", sender_id="agent_result", chat_id=source.key,
            content=f"{label}\n\n{text}".rstrip(), session_key_override=source.key,
            session_generation=source.generation, require_existing_session=True,
            metadata={"injected_event": "agent_result"},
        ))
