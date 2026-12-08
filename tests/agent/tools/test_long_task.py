from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.goal_permission import goal_mutation_allowed, goal_mutation_permission
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.context import (
    RequestContext,
    current_request_context,
    request_context,
)
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.outbound_events import GoalStateSyncEvent
from nanobot.bus.queue import MessageBus
from nanobot.goal.assembly import install_goal
from nanobot.goal.runtime import GoalExecutionPolicy
from nanobot.goal.tools import CreateGoalTool, UpdateGoalTool
from nanobot.session.goal_state import GOAL_STATE_KEY, MAX_GOAL_OBJECTIVE_CHARS
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import WebuiTurnCoordinator


@asynccontextmanager
async def _open_sm(base: Path, name: str):
    case_dir = base / name
    case_dir.mkdir(parents=True, exist_ok=True)
    sm = SessionManager(case_dir)
    try:
        yield sm, case_dir
    finally:
        await sm.state.aclose()


def _goal_metadata() -> dict[str, object]:
    return {
        "original_command": "/goal",
        "original_content": "/goal implement the agreed plan",
        "goal_requested": True,
    }


def _request_context(
    *,
    chat_id: str = "c1",
    metadata: dict[str, object] | None = None,
    original_user_text: str | None = "/goal implement the agreed plan",
    channel: str = "websocket",
) -> RequestContext:
    return RequestContext(
        channel=channel,
        chat_id=chat_id,
        session_key=f"{channel}:{chat_id}",
        original_user_text=original_user_text,
        metadata=metadata if metadata is not None else _goal_metadata(),
    )


def _tools(
    sm: SessionManager,
    *,
    metadata: dict[str, object] | None = None,
) -> tuple[CreateGoalTool, UpdateGoalTool, RequestContext]:
    create = CreateGoalTool(sessions=sm)
    update = UpdateGoalTool(sessions=sm)
    rc = _request_context(metadata=metadata)
    return create, update, rc


async def _bound_context(sm: SessionManager, ctx: RequestContext) -> RequestContext:
    if ctx.session_generation is not None or ctx.session_key is None:
        return ctx
    session = await sm.state.get_header(ctx.session_key)
    return replace(ctx, session_generation=session.generation)


async def _execute(tool, ctx: RequestContext, *, allowed: bool = True, **kwargs):
    ctx = await _bound_context(tool._sessions, ctx)
    with request_context(ctx), goal_mutation_permission(allowed):
        return await tool.execute(**kwargs)


@pytest.mark.asyncio
async def test_goal_tool_lifecycle_create_replace_complete_and_noop(tmp_path):
    # Create goal records metadata, persists across reloads, and drives continuation prompt
    async with _open_sm(tmp_path, "create") as (sm, case_dir):
        create, _update, ctx = _tools(sm)
        await sm.state.get("websocket:c1")

        out = await _execute(create, ctx, objective="Do the thing", ui_summary="thing")
        assert "Goal recorded" in out

        sess = sm.get_or_create("websocket:c1")
        blob = sess.metadata.get(GOAL_STATE_KEY)
        assert isinstance(blob, dict)
        assert blob["status"] == "active"
        assert blob["objective"] == "Do the thing"
        assert blob["ui_summary"] == "thing"
        assert SessionManager(case_dir).get_or_create(sess.key).metadata[GOAL_STATE_KEY] == blob
        with GoalExecutionPolicy(sm.state).scope(sess.key, sess.generation, persistent=True) as scope:
            assert "Do the thing" in await scope.continuation_prompt()

    # Replace keeps goal active with new objective and records previous_objective
    async with _open_sm(tmp_path, "replace") as (sm, case_dir):
        create, update, ctx = _tools(sm)
        await _execute(create, ctx, objective="Old")
        out = await _execute(
            update,
            _request_context(),
            action="replace",
            objective="New",
            ui_summary="new",
        )
        assert "Goal replaced" in out
        sess = sm.get_or_create("websocket:c1")
        blob = sess.metadata[GOAL_STATE_KEY]
        assert blob["status"] == "active"
        assert blob["objective"] == "New"
        assert blob["previous_objective"] == "Old"
        assert blob["ui_summary"] == "new"
        assert SessionManager(case_dir).get_or_create(sess.key).metadata[GOAL_STATE_KEY] == blob
        with GoalExecutionPolicy(sm.state).scope(sess.key, sess.generation, persistent=True) as scope:
            assert "New" in await scope.continuation_prompt()

    # Complete closes active goal and revokes create_goal permission for the rest of the turn
    async with _open_sm(tmp_path, "complete") as (sm, _case_dir):
        create, update, ctx = _tools(sm)
        ctx = await _bound_context(sm, ctx)
        with request_context(ctx), goal_mutation_permission(True):
            await create.execute(objective="X")
            out = await update.execute(action="complete", recap="Done.")
            denied = await create.execute(objective="Another")
            assert goal_mutation_allowed() is False

        assert "marked complete" in out
        assert "create_goal is unavailable for this turn" in str(denied)
        blob = sm.get_or_create("websocket:c1").metadata.get(GOAL_STATE_KEY)
        assert blob["status"] == "completed"
        assert blob["recap"] == "Done."

    # Update without an active goal returns a no-op message
    async with _open_sm(tmp_path, "noop") as (sm, _case_dir):
        _create, update, ctx = _tools(sm)
        out = await _execute(update, ctx, action="complete", recap="n/a")
        assert "No active" in out


@pytest.mark.asyncio
async def test_goal_permission_gates_and_disallowed_agent_cancel(tmp_path):
    # create_goal rejects without explicit goal permission
    async with _open_sm(tmp_path, "create_denied") as (sm, _case_dir):
        create, _update, ctx = _tools(sm)
        sess = sm.get_or_create("websocket:c1")
        sess.add_message("user", "/goal implement the old plan")
        sess.add_message("assistant", "The old goal is complete.")
        sess.add_message("user", "Handle this as an ordinary one-time task.")

        out = await _execute(create, ctx, allowed=False, objective="Implement another plan.")
        assert "create_goal is unavailable for this turn" in str(out)
        assert "/goal <task>" in str(out)
        assert GOAL_STATE_KEY not in sess.metadata

    # Active-goal create_goal failure preserves permission so replace can still run
    async with _open_sm(tmp_path, "preserve_perm") as (sm, _case_dir):
        create, update, initial_context = _tools(sm)
        assert "Goal recorded" in await _execute(create, initial_context, objective="Old")

        replacement_context = await _bound_context(sm, _request_context())
        with request_context(replacement_context), goal_mutation_permission(True):
            create_out = await create.execute(objective="New")
            assert goal_mutation_allowed() is True
            replace_out = await update.execute(action="replace", objective="New")
            assert goal_mutation_allowed() is True

        assert "already active" in str(create_out)
        assert "Goal replaced" in replace_out

    # update_goal(action="replace") requires explicit permission and allows repeated replaces in-turn
    async with _open_sm(tmp_path, "replace_perm") as (sm, _case_dir):
        create, update, initial_context = _tools(sm)
        assert "Goal recorded" in await _execute(create, initial_context, objective="Old")
        ordinary_context = _request_context(original_user_text="Continue the existing objective.")

        unauthorized = await _execute(
            update,
            ordinary_context,
            allowed=False,
            action="replace",
            objective="Unrequested",
        )
        assert "replacing the goal is unavailable for this turn" in str(unauthorized)
        assert "/goal <task>" in str(unauthorized)
        assert sm.get_or_create("websocket:c1").metadata[GOAL_STATE_KEY]["objective"] == "Old"

        replace_context = await _bound_context(sm, _request_context())
        with request_context(replace_context), goal_mutation_permission(True):
            assert "Goal replaced" in await update.execute(action="replace", objective="New")
            reused = await update.execute(action="replace", objective="Another")
            assert goal_mutation_allowed() is True

        assert "Goal replaced" in reused
        assert sm.get_or_create("websocket:c1").metadata[GOAL_STATE_KEY]["objective"] == "Another"

    # Agent cannot cancel either an active or a blocked goal
    for status in ("active", "blocked"):
        async with _open_sm(tmp_path, f"cancel_{status}") as (sm, _case_dir):
            create, update, ctx = _tools(sm)
            await _execute(create, ctx, objective="Finish the task")
            if status == "blocked":
                await _execute(update, ctx, action="block", recap="Waiting for access")
            before = (await sm.state.read_header("websocket:c1")).metadata[GOAL_STATE_KEY]
            result = await _execute(update, ctx, action="cancel", recap="Cancelled by agent")
            assert result.is_error, f"status={status}"
            assert "complete, block, or replace" in result, f"status={status}"
            assert (await sm.state.read_header("websocket:c1")).metadata[GOAL_STATE_KEY] == before
            guidance = await create.runtime_context_provider()(_request_context(metadata={}))
            assert guidance is not None and "/cancel_goal" in guidance.content
            assert f"Goal ({status}):\nFinish the task" in guidance.content


@pytest.mark.asyncio
async def test_goal_persistence_metadata_isolation_rollback_and_size_limits(tmp_path, monkeypatch):
    # Goal context and mutations only read session metadata, never conversation history
    async with _open_sm(tmp_path, "metadata_only") as (sm, case_dir):
        stored = sm.get_or_create("websocket:c1")
        stored.add_message("user", "Keep the previous conversation.")
        stored.add_message("assistant", "Previous answer.")
        sm.save(stored)
        create, update, ctx = _tools(sm)

        def history_unavailable(*_args, **_kwargs):
            pytest.fail("goal metadata operations must not request conversation history")

        with monkeypatch.context() as mp:
            mp.setattr(sm.state, "get", history_unavailable)
            mp.setattr(sm.state, "read", history_unavailable)
            ordinary = _request_context(metadata={}, original_user_text="Continue.")
            assert await create.runtime_context_provider()(ordinary) is None
            assert "Goal recorded" in await _execute(create, ctx, objective="Preserve history")
            context = await create.runtime_context_provider()(ordinary)
            assert context is not None and "Preserve history" in context.content
            assert "marked complete" in await _execute(update, ordinary, action="complete")
            assert await create.runtime_context_provider()(ordinary) is None

            reopened = SessionManager(case_dir).get_or_create(stored.key)
            assert reopened.messages == stored.messages
            assert reopened.metadata[GOAL_STATE_KEY]["status"] == "completed"

    # Goal state mutations roll back in-memory and on-disk on save failure
    async with _open_sm(tmp_path, "rollback") as (sm, case_dir):
        create, update, _context = _tools(sm)
        sess = sm.get_or_create("websocket:c1")
        sess.metadata["marker"] = {"keep": True}
        sm.save(sess)
        create_context = _request_context()

        def fail_save(*_args, **_kwargs):
            raise OSError("disk unavailable")

        with monkeypatch.context() as mp:
            mp.setattr(sm._store, "replace_metadata", fail_save)
            with pytest.raises(OSError, match="disk unavailable"):
                await _execute(create, create_context, objective="Old")

        assert sess.metadata == {"marker": {"keep": True}}
        assert GOAL_STATE_KEY not in SessionManager(case_dir).get_or_create("websocket:c1").metadata

        assert "Goal recorded" in await _execute(create, create_context, objective="Old")
        sess = sm.get_or_create("websocket:c1")
        replace_context = _request_context()

        with monkeypatch.context() as mp:
            mp.setattr(sm._store, "replace_metadata", fail_save)
            with pytest.raises(OSError, match="disk unavailable"):
                await _execute(update, replace_context, action="replace", objective="New")

        assert sess.metadata[GOAL_STATE_KEY]["objective"] == "Old"
        assert sess.metadata["marker"] == {"keep": True}
        persisted = SessionManager(case_dir).get_or_create("websocket:c1").metadata
        assert persisted[GOAL_STATE_KEY]["objective"] == "Old"
        assert persisted["marker"] == {"keep": True}

        assert "Goal replaced" in await _execute(
            update, replace_context, action="replace", objective="New",
        )
        sess = sm.get_or_create("websocket:c1")
        assert sess.metadata["marker"] == {"keep": True}
        assert (
            SessionManager(case_dir).get_or_create("websocket:c1").metadata[GOAL_STATE_KEY]["objective"]
            == "New"
        )

    # Goal tools reject oversized objectives and accept the exact boundary length
    async with _open_sm(tmp_path, "oversized") as (sm, _case_dir):
        create = CreateGoalTool(sessions=sm)
        create_context = _request_context()
        oversized = "x" * (MAX_GOAL_OBJECTIVE_CHARS + 1)

        create_out = await _execute(create, create_context, objective=oversized)
        assert f"must not exceed {MAX_GOAL_OBJECTIVE_CHARS}" in str(create_out)
        assert GOAL_STATE_KEY not in sm.get_or_create("websocket:c1").metadata
        assert "Goal recorded" in await _execute(
            create, create_context, objective="x" * MAX_GOAL_OBJECTIVE_CHARS,
        )

        update = UpdateGoalTool(sessions=sm)
        replace_out = await _execute(
            update, _request_context(), action="replace", objective=oversized,
        )
        assert f"must not exceed {MAX_GOAL_OBJECTIVE_CHARS}" in str(replace_out)
        assert len(sm.get_or_create("websocket:c1").metadata[GOAL_STATE_KEY]["objective"]) == (
            MAX_GOAL_OBJECTIVE_CHARS
        )


@pytest.mark.asyncio
async def test_goal_request_context_isolation_and_sync_events(tmp_path):
    # Concurrent tasks keep RequestContext and mutation permission isolated
    async with _open_sm(tmp_path, "per_task") as (sm, _case_dir):
        create = CreateGoalTool(sessions=sm)
        update = UpdateGoalTool(sessions=sm)
        ctx_a = await _bound_context(sm, RequestContext(
            channel="websocket", chat_id="a", session_key="websocket:a", metadata=_goal_metadata(),
        ))
        ctx_b = await _bound_context(sm, RequestContext(
            channel="websocket", chat_id="b", session_key="websocket:b", metadata=_goal_metadata(),
        ))
        task_a = asyncio.create_task(_execute(create, ctx_a, objective="Goal A"))
        task_b = asyncio.create_task(_execute(create, ctx_b, objective="Goal B"))
        await asyncio.gather(task_a, task_b)

        assert sm.get_or_create("websocket:a").metadata[GOAL_STATE_KEY]["objective"] == "Goal A"
        assert sm.get_or_create("websocket:b").metadata[GOAL_STATE_KEY]["objective"] == "Goal B"

        a_revoked = asyncio.Event()

        async def complete_a() -> None:
            with request_context(ctx_a), goal_mutation_permission(True):
                await update.execute(action="complete", recap="Done A")
                assert goal_mutation_allowed() is False
                a_revoked.set()

        async def replace_b() -> None:
            with request_context(ctx_b), goal_mutation_permission(True):
                await a_revoked.wait()
                assert goal_mutation_allowed() is True
                await update.execute(action="replace", objective="Goal B2")

        await asyncio.gather(complete_a(), replace_b())
        assert sm.get_or_create("websocket:a").metadata[GOAL_STATE_KEY]["recap"] == "Done A"
        assert sm.get_or_create("websocket:b").metadata[GOAL_STATE_KEY]["objective"] == "Goal B2"

    # ToolRegistry does not leak request context after scope exits
    async with _open_sm(tmp_path, "registry_scope") as (sm, _case_dir):
        registry = ToolRegistry()
        registry.register(CreateGoalTool(sessions=sm))
        registry.register(UpdateGoalTool(sessions=sm))
        sess = sm.get_or_create("websocket:c1")
        sess.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "Old"}
        sm.save(sess)
        ctx = await _bound_context(sm, _request_context())

        with request_context(ctx), goal_mutation_permission(True):
            create_out = await registry.execute("create_goal", {"objective": "New"})
            complete_out = await registry.execute(
                "update_goal", {"action": "complete", "recap": "Old goal done."},
            )
            denied_out = await registry.execute("create_goal", {"objective": "Denied"})
            assert goal_mutation_allowed() is False

        assert "already active" in str(create_out)
        assert "marked complete" in str(complete_out)
        assert "create_goal is unavailable for this turn" in str(denied_out)
        assert current_request_context() is None

        leaked_out = await registry.execute("create_goal", {"objective": "Leaked"})
        assert "missing routing context" in str(leaked_out)
        assert sm.get_or_create(sess.key).metadata[GOAL_STATE_KEY]["status"] == "completed"

    # Goal state sync events publish active payload on create and inactive on complete
    async with _open_sm(tmp_path, "sync_events") as (sm, _case_dir):
        bus = MessageBus()
        bus.publish_outbound = AsyncMock()
        WebuiTurnCoordinator(bus=bus, sessions=sm).subscribe()
        create = CreateGoalTool(sessions=sm, bus=bus)
        update = UpdateGoalTool(sessions=sm, bus=bus)
        rc = _request_context(chat_id="chat-99")
        await _execute(create, rc, objective="Objective alpha", ui_summary="alpha")

        bus.publish_outbound.assert_awaited_once()
        call = bus.publish_outbound.await_args.args[0]
        assert call.channel == "websocket"
        assert call.chat_id == "chat-99"
        assert isinstance(call.event, GoalStateSyncEvent)
        assert call.event.goal_state == {
            "active": True,
            "status": "active",
            "ui_summary": "alpha",
            "objective": "Objective alpha",
        }

        bus.publish_outbound.reset_mock()
        await _execute(
            update,
            RequestContext(channel="websocket", chat_id="chat-99", session_key="websocket:chat-99"),
            action="complete",
            recap="Done.",
        )
        bus.publish_outbound.assert_awaited_once()
        call = bus.publish_outbound.await_args.args[0]
        assert isinstance(call.event, GoalStateSyncEvent)
        assert call.event.goal_state == {"active": False}


@pytest.mark.asyncio
async def test_goal_builtin_assembly_registration_and_plugin_precedence(tmp_path, monkeypatch):
    from nanobot.agent.tools.loader import ToolLoader

    # Builtin assembly registers create_goal and update_goal with expected schema contract
    reg_dir = tmp_path / "registration"
    reg_dir.mkdir()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=reg_dir, model="test-model",
        builtin_assembly=install_goal,
    )
    try:
        create = loop.tools.get("create_goal")
        update = loop.tools.get("update_goal")
        assert create is not None and create.name == "create_goal"
        assert update is not None and update.name == "update_goal"
        assert set(create.parameters["properties"]) == {"objective", "ui_summary"}
        assert create.parameters["required"] == ["objective"]
        assert create.parameters["properties"]["objective"]["maxLength"] == MAX_GOAL_OBJECTIVE_CHARS
        assert update.parameters["properties"]["objective"]["maxLength"] == MAX_GOAL_OBJECTIVE_CHARS
        model_visible_contract = " ".join(
            (
                create.description,
                str(create.parameters),
                update.description,
                str(update.parameters),
            )
        ).lower()
        assert "authoriz" not in model_visible_contract
        assert "/goal" not in model_visible_contract
    finally:
        await loop.aclose()

    # Builtin assembly overrides external plugins but respects caller-supplied tools
    class ConflictingTool(Tool):
        @property
        def name(self):
            return "create_goal"

        @property
        def description(self):
            return "Synthetic conflicting tool"

        @property
        def parameters(self):
            return {"type": "object", "properties": {}}

        async def execute(self, **kwargs):
            return "external"

    for caller_supplied in (False, True):
        case_dir = tmp_path / f"precedence_{caller_supplied}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(ToolLoader, "_discover_plugins", lambda _self: {"external": ConflictingTool})
            registry = ToolRegistry()
            supplied = ConflictingTool()
            if caller_supplied:
                registry.register(supplied)
            p = MagicMock(aclose=AsyncMock())
            p.get_default_model.return_value = "test-model"
            loop = make_agent_loop(
                bus=MessageBus(), provider=p, workspace=case_dir, model="test-model",
                tool_registry=registry, builtin_assembly=install_goal,
            )
            try:
                if caller_supplied:
                    assert loop.tools.get("create_goal") is supplied
                else:
                    assert isinstance(loop.tools.get("create_goal"), CreateGoalTool)
            finally:
                await loop.aclose()
