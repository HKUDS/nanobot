from __future__ import annotations

import asyncio
import faulthandler
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypedDict, Unpack

from nanobot.agent.context import ContextBuilder
from nanobot.agent.execution_policy import ExecutionPolicy
from nanobot.agent.hook import AgentHook, AgentTurnHookFactory
from nanobot.agent.loop import AgentLoop
from nanobot.agent.model_presets import PresetCatalogLoader, PresetSnapshotLoader
from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.agent.tool_assembly import register_default_tools
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command import CommandRouter
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import AgentDefaults, ModelPresetConfig, ToolsConfig
from nanobot.cron.service import CronService
from nanobot.providers.base import LLMProvider
from nanobot.providers.factory import ProviderSnapshot
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RUNTIME_CONTEXT_MESSAGE_META,
    public_history_message,
)
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import RecoveryAdmission
from nanobot.triggers.local_store import LocalTriggerStore

if TYPE_CHECKING:
    from nanobot.session.display_history import HistoryFact
    from nanobot.session.manager import Session, SessionPolicy
    from nanobot.session.state import SessionState


class _LoopServices(TypedDict, total=False):
    builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter], ExecutionPolicy]
    cron_service: CronService
    local_trigger_store: LocalTriggerStore
    hook_factories: list[AgentTurnHookFactory] | None
    hooks: list[AgentHook] | None
    recovery_admission: RecoveryAdmission | None
    runtime_model_publisher: Callable[[str, str | None], None]
    turn_delivery_factory: TurnDeliveryFactory


def make_agent_loop(
    *, workspace: Path, bus: MessageBus, provider: LLMProvider,
    model: str | None = None, context_window_tokens: int | None = None,
    model_presets: dict[str, ModelPresetConfig] | None = None, model_preset: str | None = None,
    provider_snapshot_loader: Callable[..., ProviderSnapshot] | None = None,
    provider_signature: tuple[object, ...] | None = None,
    preset_snapshot_loader: PresetSnapshotLoader | None = None,
    preset_catalog_loader: PresetCatalogLoader | None = None,
    max_tool_iterations: int | None = None, session_ttl_minutes: int = 0, timezone: str = "UTC",
    tools_config: ToolsConfig | None = None, network_config: NetworkConfig | None = None,
    tool_registry: ToolRegistry | None = None,
    context_builder: ContextBuilder | None = None, session_manager: SessionManager | None = None,
    **services: Unpack[_LoopServices],
) -> AgentLoop:
    """Compose a test loop with an isolated workspace and no background idle scan."""
    settings = AgentDefaults(
        workspace=str(workspace), timezone=timezone, session_ttl_minutes=session_ttl_minutes,
        idle_compact_check_interval_seconds=0,
    )
    if max_tool_iterations is not None:
        settings.max_tool_iterations = max_tool_iterations
    if context_window_tokens is not None:
        settings.context_window_tokens = context_window_tokens
    runtime = ModelRuntimeResolver.from_provider(
        provider, model=model, context_window_tokens=settings.context_window_tokens,
        model_presets=model_presets, model_preset=model_preset, provider_signature=provider_signature,
        provider_snapshot_loader=provider_snapshot_loader, preset_catalog_loader=preset_catalog_loader,
        preset_snapshot_loader=preset_snapshot_loader,
    )
    resolved_tools_config = tools_config if tools_config is not None else ToolsConfig()
    resolved_network_config = network_config if network_config is not None else NetworkConfig()
    loop = AgentLoop(
        bus=bus, runtime_resolver=runtime, settings=settings,
        context_builder=context_builder if context_builder is not None else ContextBuilder(workspace, timezone=timezone),
        session_manager=session_manager if session_manager is not None else SessionManager(workspace),
        tool_registry=tool_registry if tool_registry is not None else ToolRegistry(),
        restrict_to_workspace=resolved_tools_config.restrict_to_workspace, **services,
    )
    register_default_tools(
        loop,
        tools_config=resolved_tools_config,
        network_config=resolved_network_config,
        provider_snapshot_loader=provider_snapshot_loader,
    )
    return loop


def visible_message(message: dict) -> dict:
    """Project raw runner or persisted messages without model-only context."""
    marker = message.get("_meta", {}).get(RUNTIME_CONTEXT_MESSAGE_META)
    if marker is not None:
        message = {**message, RUNTIME_CONTEXT_HISTORY_META: marker}
    return public_history_message(message)


async def run_session(loop: AgentLoop, msg: InboundMessage) -> None:
    """Submit input and wait for its session worker to finish."""
    await loop._enqueue_session_message(msg)
    await asyncio.gather(*loop._active_tasks[msg.session_key])


async def stop_loop(loop: AgentLoop, worker: asyncio.Task[None], *, timeout: float) -> None:
    """Stop an integration loop, retaining native shutdown stacks on timeout."""
    loop.stop()
    try:
        await asyncio.wait_for(worker, timeout=timeout)
    except TimeoutError:
        close_task = loop.sessions.state._close_task
        if close_task is not None:
            close_task.print_stack()
        faulthandler.dump_traceback()
        raise


def mock_session_manager(*_args, **_kwargs):
    """Model the asynchronous state boundary in scheduler-only unit tests."""
    from unittest.mock import AsyncMock, MagicMock

    from nanobot.session.manager import Session, SessionManager
    from nanobot.session.state import SessionState

    manager = MagicMock(spec=SessionManager)
    manager.get_or_create.side_effect = lambda key: Session(key=key)
    manager.state = MagicMock(spec=SessionState)
    manager.state.get = AsyncMock(side_effect=lambda key: manager.get_or_create(key))
    manager.state.get_replay = AsyncMock(side_effect=lambda key: manager.get_or_create(key))
    manager.state.get_header = AsyncMock(side_effect=lambda key: manager.get_or_create(key))
    manager.state.read = AsyncMock(return_value=None)
    manager.state.read_replay = AsyncMock(return_value=None)
    manager.state.read_header = AsyncMock(return_value=None)
    manager.state.read_metadata = AsyncMock(return_value=None)
    manager.state.list_session_activity = AsyncMock(return_value=[])
    return manager


def append_session_history(sessions: SessionManager, key: str, facts: list[HistoryFact]) -> None:
    """Append offline fixture/test facts with the current admitted generation."""
    sessions._require_offline_mutation()

    def append() -> None:
        session = sessions._store.load(key, history=False)
        if session is None:
            session = sessions.get_or_create(key)
            sessions._store.save(session)
        sessions._store.append_history(key, facts, expected_generation=session.generation)

    sessions._store.run_write(append)


def append_transcript_object(
    session_key: str, obj: dict[str, Any], *, sessions: SessionManager,
) -> None:
    """Offline test fixture helper; runtime writes through the async recorder."""
    from nanobot.webui.history import fact_from_record
    from nanobot.webui.transcript import _record_for_append

    append_session_history(sessions, session_key, [fact_from_record(_record_for_append(obj))])


async def run_cron_job(service: CronService, job_id: str, force: bool = False) -> bool:
    """Manually run a cron job in tests without disturbing the service's running state."""
    with service.admission.activity():
        if service.is_running(job_id):
            return False
        reload_store = service._active_executions == 0
        service._inline_jobs.add(job_id)
        try:
            if service._store_dirty:
                service._save_store()
            store = service._load_store(reload_during_execution=reload_store)
            job = next((j for j in store.jobs if j.id == job_id), None)
            if job is None:
                return False
            if service._is_unbound_agent_job(job):
                service._enforce_agent_binding(job)
                service._save_store()
                return False
            if not service._enabled(job, force=force):
                return False
            await service._execute_job(job)
            service._save_store()
            return True
        finally:
            service._inline_jobs.remove(job_id)
            if service._running:
                service._arm_timer()


async def set_session_policy(state: SessionState, key: str, policy: SessionPolicy) -> None:
    """Configure runtime policy on a durable session in tests."""
    def configure() -> None:
        session = state._load(key)
        assert session is not None and session.policy.persist
        with state._cache_lock:
            state._policies[key] = policy
        session.policy = policy
        state._publish(session)

    await state._execute(key, configure)


def peek_session(state: SessionState, key: str) -> Session | None:
    """Inspect a detached full cached session view in tests without storage I/O."""
    session = state._cached_view(key)
    if session is None or session.message_offset > 0:
        return None
    return state._draft(session)
