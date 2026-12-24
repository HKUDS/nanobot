"""Conversation-scoped operations shared by direct mentions and the agents tool."""

from __future__ import annotations

import asyncio
import re
from typing import TYPE_CHECKING, Any

from nanobot.agent.named_agents.profiles import AgentProfile, AgentRegistry
from nanobot.agent.named_agents.sessions import AgentSessions, is_remote, work_link, work_ref
from nanobot.agent.named_agents.tasks import AgentTasks
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import InboundMessage
from nanobot.security.workspace_access import WorkspaceScope, WorkspaceScopeError
from nanobot.session.agent_tasks import AgentTask
from nanobot.session.manager import Session
from nanobot.triggers.local_session_turns import local_trigger
from nanobot.utils.cancellation import shield_and_drain

if TYPE_CHECKING:
    from nanobot.agent.session_inbox import SessionInbox
    from nanobot.agent.tools.context import RequestContext

_ANSWER = re.compile(r"^/answer(?:\s+(\S+)(?:\s+(.+))?)?$", re.DOTALL)
_MENTION = re.compile(r"^@(?:\[([^\]\s]+)\]|([^\s@]+))\s+(.+)$", re.DOTALL)


def _remote(source: Session) -> bool:
    return is_remote(source.key, source.metadata)


def _receipt(name: str, task: AgentTask, *, continued: bool) -> dict[str, Any]:
    return {"agent": name, "task_id": task.task_id, "session_key": task.session_key,
            "session_ref": work_link(task.session_key), "continued": continued}


class NamedAgentService:
    def __init__(
        self, *, registry: AgentRegistry, sessions: AgentSessions, tasks: AgentTasks,
    ):
        self.registry = registry
        self.sessions = sessions
        self.tasks = tasks
        self.lock = asyncio.Lock()
        self._continuing: SessionInbox | None = None

    def should_defer(self, msg: InboundMessage) -> bool:
        # The queue may have changed hands during the task write. Only defer a correction
        # behind the exact assignment queue we checked, never behind a new direct turn.
        if self.tasks.current(msg) and self.sessions.inbox(msg.session_key) is not self._continuing:
            raise ValueError("This work chat is in use. Wait for the direct turn to finish.")
        # Assignments, corrections and returns need their own turns, not mid-turn injection.
        return (msg.sender_id in ("agent_result", "agent") or self.tasks.is_active(msg.session_key)
                or (msg.is_user_input and self.is_direct_request(msg)))

    @staticmethod
    def is_direct_request(msg: InboundMessage) -> bool:
        text = msg.content.strip()
        return bool(_MENTION.match(text) or _ANSWER.match(text))

    def available(self, source: Session) -> list[AgentProfile]:
        return [p for p in self.registry.list() if not _remote(source) or p.allow_remote]

    def authorize(self, source: Session, profile: AgentProfile, *, owner: AgentProfile | None = None) -> None:
        if source.metadata.get("agent_task_id"):
            raise ValueError("Use subagents for independent parts of this assignment")
        if profile.archived or (_remote(source) and not profile.allow_remote):
            raise ValueError("Agent unavailable for this conversation")
        if not source.policy.persist or not source.policy.log_content:
            raise ValueError("Cannot delegate private chats")
        owner = owner or self.registry.get(source.metadata.get("agent_id", "default"))
        if owner.archived or "agents" in owner.disabled_tools or "agents" in source.policy.disabled_tools:
            raise ValueError("Agent delegation disabled")
        if (not (source.policy.disabled_tools | frozenset(owner.disabled_tools)).issubset(profile.disabled_tools)
                or not set(owner.disabled_skills).issubset(profile.disabled_skills)):
            raise ValueError("Target agent would gain additional tools or skills")

    async def delegate(
        self, source: Session, scope: WorkspaceScope | None, *, agent: str, task: str,
        ref: str = "", fresh: bool = False, media: list[str] | None = None,
    ) -> dict[str, Any]:
        task = task.strip()
        if not task or task.startswith("/"):
            raise ValueError("Provide a task, not a slash command")
        async with self.lock:
            profile = self.registry.resolve(agent)
            self.authorize(source, profile)
            ref = ref[:512] or work_ref(task)
            session = await self.sessions.matching_work(source, profile.id, ref) if ref and not fresh else ""
            self.tasks.check_capacity(source.key, session)
            if session:
                target = await self.sessions.target(session, source)
                if target.metadata["agent_id"] != profile.id:
                    raise ValueError("Session belongs to another agent")
                self.sessions.check_scope(scope, target.metadata.get("workspace_scope", {}))
            else:
                key, _ = await self.sessions.open(
                    profile, source=source, scope=scope, ref=ref, title=f"{profile.name} — {task.splitlines()[0]}",
                )
                target = await self.sessions.target(key, source)
            assignment = await self._start(source, target, task, media, assigned=self.tasks.is_active(target.key))
        return _receipt(profile.name, assignment, continued=bool(session))

    async def _task_target(self, source: Session, scope: WorkspaceScope | None, task: AgentTask) -> Session:
        target = await self.sessions.target(task.session_key, source)
        if (target.generation != task.session_generation or target.metadata.get("agent_task_id") != task.task_id
                or target.metadata.get("agent_id") != task.agent_id):
            raise ValueError("No accessible task matches this request")
        self.authorize(source, self.registry.get(task.agent_id))
        self.sessions.check_scope(scope, target.metadata.get("workspace_scope", {}))
        return target

    async def _answer(
        self, source: Session, scope: WorkspaceScope, question_id: str, reply: str,
    ) -> str:
        # Only a direct user reply can consume a question. Never let a coordinator guess
        # whether unrelated conversation, a correction or a delayed result was an answer.
        async with self.lock:
            pending = await self.tasks.waiting(source, question_id)
            if not question_id:
                prompts: list[str] = []
                for task in pending:
                    try:
                        await self._task_target(source, scope, task)
                    except (ValueError, WorkspaceScopeError):
                        continue
                    prompts.append(f"{task.title}\n{self.tasks.format_question(task)}")
                return "\n\n".join(prompts) or "No pending questions"
            if len(pending) != 1:
                return "No matching question"
            task = pending[0]
            target = await self._task_target(source, scope, task)
            assert task.question
            if not reply:
                return self.tasks.format_question(task)
            await self.resume(source, target, task, reply, answer=True)
            return "Answer sent."

    async def resume(
        self, source: Session, target: Session, task: AgentTask, text: str, *, answer: bool,
    ) -> AgentTask:
        """Caller holds the delegation lock and has authorized this exact assignment."""
        if answer:
            if not text or task.status != "waiting_user" or not task.question:
                raise ValueError("No matching question")
            if re.fullmatch(r"#\d+", text):
                choices = {f"#{i}": option for i, option in enumerate(task.question.options, 1)}
                if text not in choices:
                    raise ValueError("Invalid choice. " + self.tasks.format_question(task))
                text = choices[text]
            text = f"Clarification only, not approval for actions.\n\nQuestion: {task.question.text}\nAnswer: {text}"
        elif not text or text.startswith("/"):
            raise ValueError("Provide a task, not a slash command")
        self.tasks.check_capacity(source.key, target.key)
        return await self._start(
            source, target, text, None, assigned=self.tasks.owns(task), answer_to=task if answer else None,
        )

    async def _start(
        self, source: Session, target: Session, text: str, media: list[str] | None, *,
        assigned: bool, answer_to: AgentTask | None = None,
    ) -> AgentTask:
        if self.sessions.in_direct_use(target.key, assigned=assigned):
            raise ValueError("This work chat is in use. Wait for the direct turn to finish.")
        self._continuing = self.sessions.inbox(target.key)
        try:
            return await shield_and_drain(self.tasks.start(source, target, text, media, answer_to=answer_to))
        finally:
            self._continuing = None

    async def direct_request(
        self, msg: InboundMessage, source: Session, scope: WorkspaceScope,
    ) -> str | None:
        if msg.sender_id == "agent" or not msg.is_user_input:
            return None
        if answer := _ANSWER.match(msg.content.strip()):
            if msg.channel == "system" or local_trigger(msg.metadata) or DELIVERY_RUN_META in msg.metadata:
                return None
            try:
                return await self._answer(source, scope, *answer.groups(""))
            except (ValueError, WorkspaceScopeError) as exc:
                return str(exc)
        match = _MENTION.match(msg.content.strip())
        if not match:
            return None
        explicit, plain, text = match.groups()
        name = explicit or plain
        if not explicit:
            if not any(p.name.casefold() == name.casefold() for p in self.available(source)):
                return None
            if await self.sessions.has_handle(name):
                return None
        try:
            receipt = await self.delegate(source, scope, agent=name, task=text, media=msg.media)
        except (ValueError, WorkspaceScopeError) as exc:
            return str(exc)
        if _remote(source):
            return f"@{receipt['agent']} …"
        return f"[@{receipt['agent']}]({receipt['session_ref']}) …"

    async def action(
        self, ctx: RequestContext, action: str, *, agent: str = "", task: str = "",
        ref: str = "", fresh: bool = False, task_id: str = "",
    ) -> object:
        if not ctx.session_key or not ctx.persist_session or not ctx.log_content:
            raise ValueError("Agent operations need a persistent session")
        source = await self.sessions.source(ctx.session_key, ctx.session_generation)
        if action == "list":
            return [{"name": p.name, "description": p.description} for p in self.available(source)]
        if action == "work":
            profile_id = self.registry.resolve(agent).id if agent else ""
            visible = {p.id: p.name for p in self.available(source)}
            return [{**row, "agent": visible[row["agent_id"]], "session_ref": work_link(row["session_key"])}
                    for row in await self.sessions.rows(source, profile_id)
                    if row["agent_id"] in visible and (not ref or ref in (row["agent_ref"], row["title"]))][:50]
        if source.metadata.get("agent_home"):
            if action == "delegate" and not agent:
                agent = source.metadata["agent_id"]
            if action not in ("delegate", "continue", "stop"):
                raise ValueError("Only task coordination is allowed in the home chat")
        if action == "remember":
            owner = source.metadata.get("agent_id", "default")
            if owner == "default" or not task.strip() or _remote(source):
                raise ValueError("Only a local named agent can add a note to its own memory")
            async with self.lock:
                await asyncio.to_thread(self.registry.remember, owner, task)
            return "Saved."
        if action in ("stop", "continue"):
            if not task_id:
                raise ValueError("A task_id is required to continue or stop work")
            async with self.lock:
                current = await self.tasks.lookup(source, task_id)
                target = await self._task_target(source, ctx.workspace_scope, current)
                if action == "stop":
                    return {"stopped": await self.tasks.stop(source, target.key)}
                if not ctx.can_receive_background_results:
                    raise ValueError("Background delegation requires a running gateway")
                assignment = await self.resume(source, target, current, task.strip(), answer=False)
                receipt = _receipt(self.registry.get(current.agent_id).name, assignment, continued=True)
        elif action == "delegate":
            if not ctx.can_receive_background_results:
                raise ValueError("Background delegation requires a running gateway")
            receipt = await self.delegate(source, ctx.workspace_scope, agent=agent, task=task, ref=ref, fresh=fresh)
        else:
            raise ValueError("Unknown agent action")
        # Results are queued behind the originating turn, never injected into a waiting tool call.
        return {**receipt, "delivery": (
            "Accepted. The reply will appear here automatically after you end this turn. "
            "Acknowledge with [@name](session_ref) now. Do not sleep, poll or fetch the answer."
        )}
