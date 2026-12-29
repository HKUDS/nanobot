from __future__ import annotations

import asyncio
import dataclasses
import os
import time
import weakref
from collections.abc import Coroutine, Iterable, Mapping
from contextlib import AbstractContextManager, AsyncExitStack, ExitStack, nullcontext, suppress
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum, auto
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable, TypeVar, cast

from loguru import logger

from nanobot.agent import context as agent_context
from nanobot.agent import model_presets as preset_helpers
from nanobot.agent.autocompact import AutoCompact
from nanobot.agent.context import ContextBuilder, PersistedPromptContextResolver, TranscriptInput
from nanobot.agent.context_governance import (
    ContextGovernanceConfig,
    ContextWindowExceededError,
    with_replay_opener,
)
from nanobot.agent.execution_policy import ExecutionControlError, ExecutionPolicy, ExecutionScope
from nanobot.agent.hook import AgentHook, AgentTurnHookFactory
from nanobot.agent.memory import ArchiveError, Consolidator
from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.agent.pending_inputs import PendingInputs
from nanobot.agent.runner import AgentCheckpoint, AgentRunner, AgentRunResult, AgentRunSpec
from nanobot.agent.session_inbox import SessionExecutionClosedError, SessionInbox, SessionInboxes
from nanobot.agent.subagent import SUBAGENT_RUN_META, SubagentService
from nanobot.agent.tools.context import (
    BACKGROUND_CHECK_META,
    RequestContext,
    bind_request_context,
    current_request_context,
    request_context,
    reset_request_context,
)
from nanobot.agent.tools.exec_session import ExecSessionManager
from nanobot.agent.tools.file_state import FileStateStore, bind_file_states, reset_file_states
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.tool_search import mcp_server_directory, tool_view
from nanobot.agent.turn_delivery import TurnDelivery, TurnDeliveryFactory
from nanobot.agent.turn_hooks import AgentTurnHookSpec, build_agent_turn_hook
from nanobot.bus.delivery import CRON_REPORT_META, DELIVERY_RUN_META, is_scheduled_result
from nanobot.bus.events import (
    INBOUND_META_MODEL_OPTIONS,
    INBOUND_META_RUNTIME_CONTROL,
    INBOUND_META_USER_SHELL,
    RUNTIME_CONTROL_SESSION_DISCARD,
    InboundMessage,
    OutboundMessage,
)
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext
from nanobot.channels.notification_routes import notification_metadata
from nanobot.command import CommandContext, CommandRouter
from nanobot.command.builtin import register_core_commands
from nanobot.command.results import as_text_message, message_text
from nanobot.command.router import CommandExpansion, command_text
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.events import NO_EVENTS, AgentEvent, EventSink
from nanobot.execution.files import exclude_file_paths
from nanobot.llm_usage.context import source_from_request
from nanobot.providers.base import LLMProvider, LLMUsage, ProviderConversationState
from nanobot.providers.codex_persistent import TurnClock
from nanobot.providers.factory import ProviderSnapshot
from nanobot.providers.model_options import ModelOptions
from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RUNTIME_CONTEXT_MESSAGE_META,
    RuntimeContextBlock,
    RuntimeContextProvider,
    append_runtime_context,
    resolve_runtime_context,
    runtime_context_blocks_from_metadata,
)
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScope,
    WorkspaceScopeResolver,
    bind_workspace_scope,
    reset_workspace_scope,
)
from nanobot.session import turn_continuation, turn_persistence
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, internal_continuation_meta
from nanobot.session.image_attachments import persist_user_image_blocks
from nanobot.session.keys import is_internal_session
from nanobot.session.manager import SESSION_CACHE_MAX_SIZE, Session, SessionManager, SessionPolicy
from nanobot.session.message_metadata import input_history_metadata
from nanobot.session.model_selection import SESSION_MODEL_KEYS, SessionModelPreset
from nanobot.session.recovery import (
    PENDING_FOLLOWUP_ID_KEY,
    RECOVERY_INBOUND_METADATA_KEY,
    REQUEST_ORIGIN_METADATA_KEY,
    RUNTIME_CHECKPOINT_KEY,
    RecoveryAdmission,
    RequestOrigin,
    pending_followups,
    request_origin_from_metadata,
    restore_pending_interruption,
    restore_runtime_checkpoint,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.state import SessionOperationQueueFullError
from nanobot.session.summary import RecoveredToolBatch, SessionSummary, SessionSummaryCheckpoint
from nanobot.utils.cancellation import shield_and_drain, task_is_cancelling
from nanobot.utils.document import reference_non_image_attachments
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.progress_events import output_events

if TYPE_CHECKING:
    from nanobot.config.schema import Config
    from nanobot.cron.service import CronService
    from nanobot.triggers.local_store import LocalTriggerStore

_T = TypeVar("_T")

def _prompt_scope_metadata(metadata: Mapping[str, Any]) -> dict[str, Any]:
    key = WORKSPACE_SCOPE_METADATA_KEY
    return {key: deepcopy(metadata[key])} if key in metadata else {}

class TurnKind(Enum):
    USER = auto()
    SYSTEM = auto()

@dataclass
class TurnContext:
    msg: InboundMessage
    session_key: str
    turn_id: str
    runtime: LLMRuntime | None
    kind: TurnKind
    delivery: TurnDelivery
    session: Session
    original_user_text: str | None = None
    history: list[dict[str, Any]] = field(default_factory=list)
    history_positions: tuple[int, ...] = ()
    recovered_batch: RecoveredToolBatch | None = None
    transcript_input: TranscriptInput | None = None
    provider_state: ProviderConversationState | None = field(default=None, repr=False)
    request_context: RequestContext | None = None
    runtime_context_blocks: list[RuntimeContextBlock] = field(default_factory=list)
    attributes: dict[str, Any] = field(default_factory=dict)
    final_content: str | None = None
    all_messages: list[dict[str, Any]] = field(default_factory=list)
    stop_reason: str = ""
    execution_failure: str | None = None
    failure_error_kind: str | None = None
    failure_message: str | None = None
    streamed_content: bool = False
    input_persisted_early: bool = False
    save_skip: int = 0
    outbound: OutboundMessage | None = None
    suppress_response: bool = False
    events: EventSink = NO_EVENTS
    streaming: bool = False
    on_runtime_admitted: Callable[[LLMRuntime], Awaitable[None]] | None = None
    pending_queue: asyncio.Queue[InboundMessage] | None = None
    pending_summary: SessionSummary | None = None
    summary_checkpoint: SessionSummaryCheckpoint | None = None
    provider_compaction_applied: bool = False
    ephemeral: bool = False
    commit_session: bool = True
    run_extra_hooks_for_ephemeral: bool = False
    hooks: list[AgentHook] = field(default_factory=list)
    hook_factories: list[AgentTurnHookFactory] = field(default_factory=list)
    tools: ToolRegistry | None = None
    turn_wall_started_at: float = field(default_factory=time.time)
    run_started_at: float = field(init=False, repr=False)
    turn_latency_ms: int | None = None
    usage: LLMUsage | None = None

    def require_runtime(self) -> LLMRuntime:
        if self.runtime is None:
            raise RuntimeError("turn runtime is not initialized; BUILD must run before this stage")
        return self.runtime

class AgentLoop:
    @property
    def tool_names(self) -> list[str]: return self.tools.tool_names

    @property
    def exec_session_manager(self) -> ExecSessionManager: return self._exec_session_manager

    def __init__(self, *, bus: MessageBus, context_builder: ContextBuilder, runtime_resolver: ModelRuntimeResolver,
        session_manager: SessionManager, tool_registry: ToolRegistry, settings: AgentDefaults,
        restrict_to_workspace: bool = False, cron_service: CronService | None = None,
        hooks: list[AgentHook] | None = None, hook_factories: list[AgentTurnHookFactory] | None = None,
        turn_delivery_factory: TurnDeliveryFactory | None = None, restart_mode: str = "auto",
        local_trigger_store: LocalTriggerStore | None = None, recovery_admission: RecoveryAdmission | None = None,
        builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter],
        ExecutionPolicy] | None = None):
        self.bus = bus
        self.execution_policy: ExecutionPolicy | None = None
        self._recovery_admission = recovery_admission
        if turn_delivery_factory is not None and turn_delivery_factory.bus is not bus:
            raise ValueError("turn delivery factory must use the agent message bus")
        self.turn_delivery_factory = turn_delivery_factory if turn_delivery_factory is not None else TurnDeliveryFactory(bus)
        self.runtime_event_publisher = self.turn_delivery_factory.runtime_event_publisher
        self.settings_store = SettingsStore.from_defaults(settings, restart_mode=restart_mode)
        self.context = context_builder
        self.workspace = context_builder.workspace
        self.runtime_resolver = runtime_resolver
        self.cron_service = cron_service
        self.local_trigger_store = local_trigger_store
        self.restrict_to_workspace = restrict_to_workspace
        self.workspace_scopes = WorkspaceScopeResolver(
            default_workspace=self.workspace, default_restrict_to_workspace=self.restrict_to_workspace)
        self._start_time = time.time()
        self._extra_hooks: list[AgentHook] = hooks or []
        self._hook_factories: list[AgentTurnHookFactory] = hook_factories or []
        self.sessions = session_manager
        self._file_state_store = FileStateStore(max_sessions=SESSION_CACHE_MAX_SIZE)
        self.sessions.set_delete_observer(self._file_state_store.discard)
        self.tools = tool_registry
        self._exec_session_manager = ExecSessionManager()
        self.runner = AgentRunner()
        def _build_compaction_messages(*, history: list[dict[str, Any]], current_message: str | None,
            runtime: LLMRuntime, channel: str | None = None, session_summary: SessionSummary | None = None,
            workspace: Path | None = None, session_key: str | None = None) -> list[dict[str, Any]]:
            messages = self.context.build_transcript(TranscriptInput(history=with_replay_opener(history) if session_summary else history,
                current_message=current_message, session_summary=session_summary), channel=channel,
                workspace=workspace, has_cron=self.tools.has("cron"),
                mcp_servers=mcp_server_directory(tool_view(self.tools)))
            return self.runner.context_governor.prepare_for_model(
                ContextGovernanceConfig(runtime.provider, runtime.model, self.tools, workspace or self.workspace,
                    session_key, self.settings_store.current.max_tool_result_chars), messages)
        self.consolidator = Consolidator(store=self.context.memory, sessions=self.sessions,
            build_messages=_build_compaction_messages,
            get_tool_definitions=lambda: tool_view(self.tools).get_definitions(),
            resolve_prompt_context=PersistedPromptContextResolver(workspace_scopes=self.workspace_scopes))
        self._running = False
        self._runtime_context_providers: list[RuntimeContextProvider] = []
        self._active_tasks: dict[str, set[asyncio.Task[Any]]] = {}
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._close_lock = asyncio.Lock()
        self._session_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()
        self._pending_queues = SessionInboxes(bus.admission, self._get_session_lock,
            lambda key, inbox: self._track_active_task(key, asyncio.create_task(self._run_session_queue(key, inbox))),
            self._prepare_followup)
        self._preserve_inflight_turns_on_shutdown = False
        async def _submit_subagent_turn(msg: InboundMessage) -> None:
            if msg.is_user_input:
                await self.runtime_event_publisher.user_input_accepted(msg, msg.session_key)
            await self._enqueue_session_message(msg)
        async def _cancel_subagent_session(key: str) -> int:
            try:
                return await self._cancel_active_tasks(key)
            except SessionExecutionClosedError:
                return 0
        self.subagents = SubagentService(bus=bus, sessions=self.sessions, settings_store=self.settings_store,
            enqueue_turn=_submit_subagent_turn, cancel_session=_cancel_subagent_session,
            cleanup_session_processes=self._exec_session_manager.terminate_by_owner,
            resolve_preset=lambda name: preset_helpers.normalize_preset_name(name,
            dict(self.runtime_resolver.model_presets)), max_concurrent_subagents=settings.max_concurrent_subagents)
        max_concurrent_requests = int(os.environ.get("NANOBOT_MAX_CONCURRENT_REQUESTS", "0"))
        self._concurrency_gate: asyncio.Semaphore | None = (
            asyncio.Semaphore(max_concurrent_requests) if max_concurrent_requests > 0 else None)
        self.auto_compact = AutoCompact(sessions=self.sessions, consolidator=self.consolidator,
            settings_store=self.settings_store,
            bind_events=lambda key: (self.turn_delivery_factory.session_events(key, s.metadata, generation=s.generation)
                if (s := self.sessions.state.peek_header(key)) is not None else NO_EVENTS),
            session_lock=self._get_session_lock)
        self._idle_compact_check_interval_s = settings.idle_compact_check_interval_seconds
        self._next_idle_compact_check_at = time.monotonic()
        self._idle_compact_check_running = False
        self.commands = CommandRouter()
        register_core_commands(self.commands)
        if builtin_assembly is not None:
            self.execution_policy = builtin_assembly(self.sessions, self.bus, self.tools, self.commands)

    @classmethod
    def from_config(cls, config: Config, bus: MessageBus | None = None, *, context_builder: ContextBuilder,
        tool_registry: ToolRegistry, provider: LLMProvider | ProviderSnapshot | None = None,
        provider_snapshot_loader: Callable[..., ProviderSnapshot] | None = None,
        preset_catalog_loader: preset_helpers.PresetCatalogLoader | None = None,
        session_manager: SessionManager | None = None, cron_service: CronService | None = None,
        local_trigger_store: LocalTriggerStore | None = None, hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        turn_delivery_factory: TurnDeliveryFactory | None = None, recovery_admission: RecoveryAdmission | None = None,
        builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter],
        ExecutionPolicy] | None = None) -> AgentLoop:
        from nanobot.agent.tool_assembly import register_default_tools
        if session_manager is None:
            session_manager = SessionManager(context_builder.workspace,
                sessions_root=config.runtime_data_dir / "sessions" if config.runtime_data_dir is not None else None)
        runtime_resolver = ModelRuntimeResolver.from_config(config, provider=provider,
            provider_snapshot_loader=provider_snapshot_loader, preset_catalog_loader=preset_catalog_loader)
        loop = cls(bus=bus if bus is not None else MessageBus(), context_builder=context_builder,
            runtime_resolver=runtime_resolver, session_manager=session_manager, tool_registry=tool_registry,
            settings=config.agents.defaults, restrict_to_workspace=config.tools.restrict_to_workspace,
            restart_mode=config.gateway.restart_mode, hooks=hooks, hook_factories=hook_factories,
            turn_delivery_factory=turn_delivery_factory, recovery_admission=recovery_admission,
            cron_service=cron_service, local_trigger_store=local_trigger_store, builtin_assembly=builtin_assembly)
        register_default_tools(loop, tools_config=config.tools, network_config=config.network,
            provider_snapshot_loader=provider_snapshot_loader)
        return loop

    def register_runtime_context_provider(self, provider: RuntimeContextProvider) -> Callable[[], None]:
        if provider in self._runtime_context_providers:
            return lambda: None
        self._runtime_context_providers.append(provider)
        def _unsubscribe() -> None:
            with suppress(ValueError):
                self._runtime_context_providers.remove(provider)
        return _unsubscribe

    def llm_runtime(self) -> LLMRuntime:
        previous = self.runtime_resolver.runtime
        runtime = self.runtime_resolver.admit()
        if (runtime.model != previous.model or runtime.model_preset != previous.model_preset
            or runtime.snapshot_signature != previous.snapshot_signature):
            self._publish_runtime_selection(runtime)
        return runtime

    def dream_runtime(self) -> LLMRuntime | None:
        return self.runtime_resolver.resolve_preset(preset) if (preset := self.settings_store.current.dream_model_preset) else None

    def refresh_runtime_config(self) -> LLMRuntime:
        self.runtime_resolver.invalidate()
        runtime = self.runtime_resolver.admit()
        self._publish_runtime_selection(runtime)
        return runtime

    async def runtime_for_session(self, session: Session, *, recover_removed: bool = True,
        input_metadata: Mapping[str, Any] | None = None) -> LLMRuntime:
        selection = SessionModelPreset.from_metadata(session.metadata)
        if selection.base_preset is None:
            runtime = self.llm_runtime()
        else:
            try:
                runtime = self.runtime_resolver.resolve_preset(selection.base_preset)
            except KeyError:
                if not recover_removed or selection.base_preset in self.runtime_resolver.model_presets:
                    raise
                logger.warning("Session '{}' references removed model preset '{}'; falling back to default",
                    session.key, selection.base_preset)
                for key in SESSION_MODEL_KEYS:
                    session.metadata.pop(key, None)
                await self.sessions.state.update_metadata(session.key, {}, remove=SESSION_MODEL_KEYS,
                    expected_generation=session.generation)
                return self.llm_runtime()
        options = (ModelOptions.parse(input_metadata[INBOUND_META_MODEL_OPTIONS])
            if input_metadata is not None and INBOUND_META_MODEL_OPTIONS in input_metadata else selection.overrides)
        return runtime.with_model_options(options)

    async def set_session_model_preset(self, session_key: str, name: str) -> LLMRuntime:
        runtime = self.runtime_resolver.resolve_preset(name)
        await self.sessions.state.update_metadata(session_key,
            SessionModelPreset(runtime.model_preset).metadata_update(), remove=SESSION_MODEL_KEYS,
            create_if_missing=True)
        return runtime

    def _publish_runtime_selection(self, runtime: LLMRuntime) -> None:
        self.runtime_event_publisher.runtime_model_changed(runtime.model, runtime.model_preset)

    @staticmethod
    def _should_log_content(session: Session | None, *, ephemeral: bool = False) -> bool:
        return False if ephemeral else session is None or (session.policy.persist and session.policy.log_content)

    @staticmethod
    def _should_retain_session_state(session: Session | None, *, ephemeral: bool, commit_session: bool) -> bool:
        return commit_session and session is not None and (not ephemeral or not session.policy.persist)

    async def _resolve_workspace_scope(self, *, channel: str, message_metadata: Mapping[str, Any],
        session: Session | None) -> WorkspaceScope:
        return await self.runner.prepare_prompt(self.workspace_scopes.for_turn, channel=channel,
            message_metadata=_prompt_scope_metadata(message_metadata),
            session_metadata=_prompt_scope_metadata(session.metadata) if session is not None else None)

    def _session_tools(self, tools: ToolRegistry | None, session: Session | None) -> ToolRegistry:
        allowed = tools if tools is not None else self.tools
        return allowed.excluding(session.policy.disabled_tools) if session is not None and session.policy.disabled_tools else allowed

    async def run(self) -> None:
        self._running = True
        try:
            logger.info("Agent loop started")
            while self._running:
                try:
                    async with asyncio.timeout(1.0):
                        msg = await self.bus.consume_inbound()
                except asyncio.TimeoutError:
                    if self._idle_compact_check_due(time.monotonic()):
                        self.schedule_background(self._check_expired_sessions_if_due())
                    continue
                except asyncio.CancelledError:
                    if not self._running or task_is_cancelling():
                        raise
                    logger.warning("Ignoring leaked CancelledError while consuming inbound messages")
                    continue
                except Exception as e:
                    logger.warning("Error consuming inbound message: {}, continuing...", e)
                    continue
                with self.bus.admission.activity():
                    try:
                        await self._dispatch_inbound(msg)
                    except SessionExecutionClosedError:
                        break
                    except (SessionOperationQueueFullError, SessionConflictError, ExecutionControlError) as exc:
                        key = msg.session_key
                        logger.warning("Session input rejected for {}: {}", key, exc)
                        if msg.is_user_input:
                            delivery = self.turn_delivery_factory.unrouted(msg, key)
                            await delivery.fail(exc, publish_completion=key not in self._pending_queues)
        finally:
            await self.aclose()

    async def _dispatch_inbound(self, msg: InboundMessage) -> None:
        raw = command_text(msg)
        key = msg.session_key
        if msg.metadata.get(INBOUND_META_RUNTIME_CONTROL) == RUNTIME_CONTROL_SESSION_DISCARD:
            await self.discard_session(key)
            return
        if (msg.require_existing_session and await self.sessions.state.read_metadata(key) is None):
            return
        if msg.is_user_input:
            await self.runtime_event_publisher.user_input_accepted(msg, key)
        if msg.channel != "system" and self.commands.is_priority(raw):
            await self._dispatch_command_inline(msg, raw, self.commands.dispatch_priority)
            return
        if (key in self._pending_queues and self._recovery_admission is not None
            and not await self._recovery_admission.admit(msg)):
            return
        if (key in self._pending_queues and msg.channel != "system" and self.commands.is_dispatchable_command(raw)):
            await self._dispatch_command_inline(msg, raw, self.commands.dispatch)
            return
        await self._enqueue_session_message(msg)

    async def _prepare_command_expansion(self, ctx: CommandContext, result: CommandExpansion) -> InboundMessage | OutboundMessage:
        if (session := ctx.session) is None:
            if ctx.msg.require_existing_session or ctx.msg.session_generation is not None:
                if (session := await self.sessions.state.read_replay(ctx.key)) is None:
                    raise SessionConflictError("command session no longer exists")
            else:
                session = await self.sessions.state.get_replay(ctx.key)
        if ctx.msg.session_generation is not None and session.generation != ctx.msg.session_generation:
            raise SessionConflictError("command belongs to a replaced session")
        if result.temporary_session_error is not None and not session.policy.persist:
            return result.temporary_session_error
        session.add_message("user", ctx.msg.content, _command=True, media=list(ctx.msg.media))
        await self.sessions.state.prepare_input(session)
        return result.message

    async def _dispatch_command_inline(self, msg: InboundMessage, raw: str, dispatch_fn: Callable[
        [CommandContext], Awaitable[CommandExpansion | InboundMessage | OutboundMessage | None]]) -> None:
        if self.commands.requires_session_queue(raw):
            await self._enqueue_session_message(msg)
            return
        async def dispatch_and_publish() -> None:
            ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, loop=self,
                is_user_turn=msg.is_user_input and msg.channel != "system" and not turn_continuation.internal_continuation_inbound(msg.metadata))
            result = await dispatch_fn(ctx)
            if isinstance(result, CommandExpansion):
                result = await self._prepare_command_expansion(ctx, result)
            if isinstance(result, InboundMessage):
                await self._enqueue_session_message(result)
            elif result is not None:
                await self.bus.publish_outbound(result)
                if ctx.after_reply:
                    ctx.after_reply()
        if msg.metadata.get(INBOUND_META_USER_SHELL) is True:
            self.schedule_background(dispatch_and_publish())
            return
        await dispatch_and_publish()

    def _idle_compact_check_due(self, now: float) -> bool:
        return (self.auto_compact.enabled and not self.bus.admission.paused
            and not self._idle_compact_check_running and now >= self._next_idle_compact_check_at)

    async def _check_expired_sessions_if_due(self) -> None:
        now = time.monotonic()
        if not self._idle_compact_check_due(now):
            return
        self._next_idle_compact_check_at = now + self._idle_compact_check_interval_s
        self._idle_compact_check_running = True
        try:
            with self.bus.admission.activity():
                await self.auto_compact.check_expired(self.schedule_background, self.runtime_for_session,
                    active_session_keys=self._pending_queues.keys())
        except SessionOperationQueueFullError:
            logger.debug("Skipping idle archival while session storage is busy")
        finally:
            self._idle_compact_check_running = False

    def maintenance(self) -> AbstractContextManager[None]:
        return self.bus.admission.pause_if_idle(self._has_pending_work)

    def _has_pending_work(self) -> bool:
        return bool(self.bus.inbound_size or self._pending_queues
            or self.bus.has_pending_events or self._active_tasks or self._background_tasks
            or self._close_lock.locked() or self._exec_session_manager.has_pending_work
            or self.subagents.has_pending_work)

    def preserve_inflight_turns_on_shutdown(self) -> None: self._preserve_inflight_turns_on_shutdown = True

    def stop(self) -> None:
        self._running = False
        logger.info("Agent loop stopping")

    async def _prepare_followup(self, msg: InboundMessage) -> InboundMessage:
        if not self._can_inject_message(msg):
            return msg
        followup_id = await self.sessions.state.queue_followup(msg.session_key, msg)
        return msg if followup_id is None else dataclasses.replace(msg, metadata={**msg.metadata, PENDING_FOLLOWUP_ID_KEY: followup_id})

    async def enqueue_if_idle(self, message: InboundMessage, prepare: Callable[[], Awaitable[bool]]) -> bool:
        key = message.session_key
        async def prepare_input() -> bool:
            previous = self.sessions.state.peek_identity(key)
            if not await prepare():
                return False
            if message.session_generation is not None and (
                previous is None or previous.generation != message.session_generation):
                self.discard_session_file_state(key)
            return True
        return await self._pending_queues.enqueue_if_idle(message, prepare_input)

    async def _enqueue_session_message(self, msg: InboundMessage) -> None: await self._pending_queues.enqueue(msg)

    async def _run_session_queue(self, session_key: str, pending: SessionInbox) -> None:
        try:
            await self._pending_queues.wait_for_controls(session_key)
            while self._pending_queues.get(session_key) is pending and not pending.empty():
                item = pending.get_nowait()
                log_content = True
                try:
                    session = self.sessions.state.peek_header(session_key)
                    log_content = self._should_log_content(session)
                    await self._dispatch_one(item, pending)
                except asyncio.CancelledError as exc:
                    self.subagents.complete_turn(item, error=exc)
                    raise
                except Exception as exc:
                    self.subagents.complete_turn(item, error=exc)
                    logger.opt(exception=log_content).error(
                        "Session worker failed one message for {}; continuing FIFO", session_key)
        except asyncio.CancelledError as exc:
            await self._cancel_pending_messages(session_key, pending, exc)
            raise
        finally:
            self._pending_queues.detach(session_key, pending)

    async def _cancel_pending_messages(self, session_key: str, pending: SessionInbox,
        error: asyncio.CancelledError) -> None:
        self._pending_queues.detach(session_key, pending)
        while not pending.empty():
            item = pending.get_nowait()
            self.subagents.complete_turn(item, error=error)
            if item.channel != "system" and self.commands.requires_session_queue(command_text(item)):
                delivery = self.turn_delivery_factory.unrouted(item, session_key)
                await delivery.complete(None, publish_completion=True)

    @staticmethod
    def _is_stale_generation(session: Session | None, delivery: TurnDelivery) -> bool:
        generation = delivery.session_generation
        return session is None or (generation is not None and session.generation != generation)

    async def _clear_if_stale_generation(self, session_key: str, delivery: TurnDelivery) -> bool:
        if self._is_stale_generation(await self.sessions.state.read_header(session_key), delivery):
            delivery.clear()
            return True
        return False

    async def _dispatch_one(self, msg: InboundMessage, pending: asyncio.Queue[InboundMessage]) -> None:
        session_key = msg.session_key
        log_content = self._should_log_content(self.sessions.state.peek_header(session_key))
        recovery_admission = self._recovery_admission
        registered_task: asyncio.Task[Any] | None = None
        lock = self._get_session_lock(session_key)
        subagent_run = msg.metadata.get(SUBAGENT_RUN_META)
        gate = nullcontext() if (isinstance(subagent_run, str) and subagent_run) else (self._concurrency_gate or nullcontext())
        delivery = self.turn_delivery_factory.unrouted(msg, session_key)
        silent_route = skip_idle = delivery.is_silent_route
        processing = False
        try:
            async with AsyncExitStack() as execution:
                try:
                    if recovery_admission is not None:
                        if isinstance(recovery_id := msg.metadata.get(RECOVERY_INBOUND_METADATA_KEY), str) and recovery_id and (registered_task := asyncio.current_task()) is not None:
                            recovery_admission.register_recovery_task(session_key, registered_task)
                        if not await recovery_admission.admit(msg):
                            logger.info("Skipped stale recovery for session {}", session_key)
                            self.subagents.complete_turn(msg, error="turn was rejected by recovery admission")
                            return
                    await execution.enter_async_context(lock)
                    await execution.enter_async_context(gate)
                    session = await self.sessions.state.read_replay(session_key)
                    if msg.session_generation is not None and (session is None or session.generation != msg.session_generation):
                        skip_idle = True
                        self.subagents.complete_turn(msg, error="required session generation was replaced")
                        return
                    processing = True
                    delivery = self.turn_delivery_factory.create(msg, session_key, enable_stream=True)
                    silent_route = delivery.is_silent_route
                    if silent_route:
                        skip_idle = True
                    response = await self._process_message(msg, pending_queue=pending, delivery=delivery, session=session)
                    await delivery.complete(response, publish_completion=not silent_route)
                    if response is not None and delivery.after_command_reply:
                        delivery.after_command_reply()
                except asyncio.CancelledError as exc:
                    logger.info("Task cancelled for session {}", session_key)
                    if not processing:
                        if self.commands.requires_session_queue(command_text(msg)):
                            await delivery.complete(None, publish_completion=True)
                        raise
                    if delivery.completed:
                        raise
                    try:
                        await delivery.abort_stream()
                    except Exception:
                        logger.opt(exception=log_content).debug("Could not close stream for cancelled session {}", session_key)
                    if self._pending_queues.is_discarding(session_key) or self._preserve_inflight_turns_on_shutdown:
                        raise
                    stale = False
                    try:
                        cancelled_session = await self.sessions.state.read_replay(session_key)
                        if self._is_stale_generation(cancelled_session, delivery):
                            delivery.clear()
                            skip_idle = stale = True
                        else:
                            assert cancelled_session is not None
                            restore_runtime_checkpoint(cancelled_session)
                            await self.sessions.state.finish_turn(cancelled_session)
                            logger.info("Saved cancelled turn for session {}", session_key)
                    except Exception as save_exc:
                        if isinstance(save_exc, SessionConflictError) and await self._clear_if_stale_generation(session_key, delivery):
                            skip_idle = stale = True
                        else:
                            logger.opt(exception=log_content).debug("Could not finalize cancelled turn for session {}", session_key)
                    if not stale:
                        if not silent_route:
                            await delivery.cancelled()
                        self.subagents.complete_turn(msg, error=exc)
                    raise
                except Exception as exc:
                    try:
                        if isinstance(exc, SessionConflictError) and await self._clear_if_stale_generation(session_key, delivery):
                            skip_idle = True
                        else:
                            logger.opt(exception=log_content).error("Error processing message for session {}", session_key)
                            if not silent_route:
                                await delivery.fail(exc, publish_completion=True)
                    finally:
                        self.subagents.complete_turn(msg, error=exc)
                finally:
                    if (processing or delivery.completed) and not skip_idle:
                        await delivery.idle()
        finally:
            if registered_task is not None and recovery_admission is not None:
                recovery_admission.unregister_recovery_task(session_key, registered_task)

    def _track_active_task(self, key: str, task: asyncio.Task[Any]) -> None:
        tasks = self._active_tasks.setdefault(key, set())
        tasks.add(task)
        task.add_done_callback(partial(self._active_task_done, key, tasks))

    def _active_task_done(self, key: str, tasks: set[asyncio.Task[Any]], task: asyncio.Task[Any]) -> None:
        tasks.discard(task)
        if not tasks and self._active_tasks.get(key) is tasks:
            self._active_tasks.pop(key, None)

    @staticmethod
    def _request_worker_cancellation(tasks: Iterable[asyncio.Task[Any]]) -> int:
        return sum(1 for task in tasks if not task.done() and not task.cancelling() and task.cancel())

    async def _cancel_active_tasks(self, key: str) -> int:
        async with self._pending_queues.controlling(key):
            return await self._cancel_session_work(key)

    async def _cancel_session_work(self, key: str) -> int:
        pending = self._pending_queues.get(key)
        current = asyncio.current_task()
        tracked = self._active_tasks.get(key, set())
        owns_queue = current in tracked
        tasks = tuple(task for task in tracked if task is not current)
        cancelled = self._request_worker_cancellation(tasks)
        journal_session = await self.sessions.state.read_header(key)
        journaled_followup_ids = (tuple(followup_id for followup in pending_followups(journal_session) if isinstance(followup_id := followup.metadata.get(PENDING_FOLLOWUP_ID_KEY),
            str)) if journal_session is not None else ())
        if tasks:
            await asyncio.shield(asyncio.gather(*tasks, return_exceptions=True))
            for task in tasks:
                self._active_task_done(key, tracked, task)
        if tasks and not owns_queue and pending is not None and self._pending_queues.get(key) is pending:
            await self._cancel_pending_messages(key, pending, asyncio.CancelledError())
        if journaled_followup_ids and journal_session is not None:
            await self.sessions.state.acknowledge_followups(key, journaled_followup_ids)
        exec_cancelled = await self._exec_session_manager.terminate_by_owner(key)
        sub_cancelled = await self.subagents.cancel_by_parent(key)
        return cancelled + exec_cancelled + sub_cancelled

    async def discard_session(self, key: str) -> None:
        with self.bus.admission.activity():
            async with self._pending_queues.controlling(key, discard=True):
                try:
                    await self.sessions.state.discard(key)
                    await self._cancel_session_work(key)
                finally:
                    self.discard_session_file_state(key)

    def discard_session_file_state(self, key: str) -> None: self._file_state_store.discard(key)

    async def aclose(self) -> None:
        async with self._close_lock:
            await self._pending_queues.close_admission()
            self._running = False
            errors: list[BaseException] = []
            current_task = asyncio.current_task()
            pending_queues = {key: self._pending_queues[key] for key, tasks in self._active_tasks.items()
                if key in self._pending_queues and any(task is not current_task for task in tasks)}
            active_tasks = tuple({task for tasks in self._active_tasks.values() for task in tasks if task is not current_task})
            self._request_worker_cancellation(active_tasks)
            try:
                if active_tasks:
                    await asyncio.shield(asyncio.gather(*active_tasks, return_exceptions=True))
                for key, tasks in tuple(self._active_tasks.items()):
                    for task in tuple(tasks):
                        if task.done():
                            self._active_task_done(key, tasks, task)
                for key, pending in pending_queues.items():
                    if self._pending_queues.get(key) is pending:
                        await self._cancel_pending_messages(key, pending, asyncio.CancelledError())
                await self._pending_queues.wait_for_controls()
                while self._background_tasks:
                    tasks = tuple(self._background_tasks)
                    await asyncio.gather(*tasks, return_exceptions=True)
                    self._background_tasks.difference_update(tasks)
            except BaseException as exc:
                errors.append(exc)
            finally:
                self._background_tasks.clear()
            for cleanup in (self.subagents.close, self._exec_session_manager.close_all,
                self.runtime_resolver.aclose, self.sessions.state.aclose):
                try:
                    await cleanup()
                except BaseException as exc:
                    errors.append(exc)
            if len(errors) == 1:
                raise errors[0]
            if errors:
                raise BaseExceptionGroup("failed to close agent resources", errors)

    def schedule_background(self, coro: Coroutine[Any, Any, Any]) -> None:
        try:
            self.bus.admission.check()
        except RuntimeMaintenanceError:
            coro.close()
            raise
        task = asyncio.create_task(coro)
        self._background_tasks.add(task)
        def _done(t: asyncio.Task[Any]) -> None:
            self._background_tasks.discard(t)
            if not t.cancelled() and (exception := t.exception()) is not None:
                logger.opt(exception=exception).error("Background task '{}' failed", t.get_name())
        task.add_done_callback(_done)

    def _get_session_lock(self, session_key: str) -> asyncio.Lock:
        if (lock := self._session_locks.get(session_key)) is None:
            self._session_locks[session_key] = lock = asyncio.Lock()
        return lock

    async def process_direct(self, content: str, session_key: str = "cli:direct", channel: str = "cli",
        chat_id: str = "direct", sender_id: str = "user", media: list[str] | None = None, on_progress: Callable[...,
        Awaitable[None]] | None = None, on_stream: Callable[[str], Awaitable[None]] | None = None,
        on_stream_end: Callable[..., Awaitable[None]] | None = None, ephemeral: bool = False,
        _run_extra_hooks_for_ephemeral: bool = False, hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None, tools: ToolRegistry | None = None,
        runtime: LLMRuntime | None = None, on_runtime_admitted: Callable[[LLMRuntime], Awaitable[None]] | None = None,
        attributes: Mapping[str, Any] | None = None,
        _session_policy: SessionPolicy | None = None) -> OutboundMessage | None:
        if channel == "system":
            raise ValueError("channel 'system' is reserved for internal messages")
        msg = InboundMessage(channel=channel, sender_id=sender_id, chat_id=chat_id, content=content, media=media or [])
        with self.bus.admission.activity():
            temporary_parent = False
            delivery: TurnDelivery | None = None
            try:
                async with self._get_session_lock(session_key):
                    session: Session | None = None
                    commit_session = True
                    if _session_policy is not None:
                        session = (await self.sessions.state.read_replay(session_key) or Session(key=session_key)
                            if not _session_policy.persist else await self.sessions.state.get_replay(session_key))
                        temporary_parent = not _session_policy.persist and not session.persisted
                        session.policy = SessionPolicy(persist=session.policy.persist and _session_policy.persist,
                            log_content=session.policy.log_content and _session_policy.log_content,
                            disabled_tools=session.policy.disabled_tools | _session_policy.disabled_tools)
                        commit_session = session.policy.persist
                    delivery = self.turn_delivery_factory.create(msg, session_key)
                    try:
                        response = await self._process_message(msg, session_key=session_key,
                            on_progress=on_progress, on_stream=on_stream, on_stream_end=on_stream_end,
                            ephemeral=ephemeral, run_extra_hooks_for_ephemeral=_run_extra_hooks_for_ephemeral,
                            hooks=hooks, hook_factories=hook_factories, tools=tools, runtime=runtime, delivery=delivery,
                            on_runtime_admitted=on_runtime_admitted,
                            attributes=dict(attributes) if attributes is not None else None,
                            session=session, commit_session=commit_session)
                        if response is not None and delivery.after_command_reply:
                            delivery.after_command_reply()
                        return as_text_message(response) if response is not None else None
                    finally:
                        if temporary_parent and (parent := self.sessions.state.peek_header(session_key)) is not None and not parent.policy.persist:
                            await self.sessions.state.delete(session_key, expected_generation=parent.generation)
            finally:
                await self.runtime_event_publisher.run_status_changed(msg, session_key, "idle")
                if delivery is not None:
                    delivery.clear()

    async def _process_message(self, msg: InboundMessage, session_key: str | None = None, on_progress: Callable[...,
        Awaitable[None]] | None = None, on_stream: Callable[[str], Awaitable[None]] | None = None,
        on_stream_end: Callable[..., Awaitable[None]] | None = None,
        pending_queue: asyncio.Queue[InboundMessage] | None = None, ephemeral: bool = False,
        run_extra_hooks_for_ephemeral: bool = False, hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None, tools: ToolRegistry | None = None,
        runtime: LLMRuntime | None = None, delivery: TurnDelivery | None = None,
        on_runtime_admitted: Callable[[LLMRuntime], Awaitable[None]] | None = None, attributes: Mapping[str,
        Any] | None = None, session: Session | None = None, commit_session: bool = True) -> OutboundMessage | None:
        if (kind := (TurnKind.USER if msg.is_user_input else TurnKind.SYSTEM)) is TurnKind.SYSTEM:
            destination = msg.chat_id.split(":", 1) if ":" in msg.chat_id else ("cli", msg.chat_id)
            key = session_key or msg.session_key_override or f"{destination[0]}:{destination[1]}"
        else:
            key = session_key or msg.session_key
        if session is None:
            session = (await self.sessions.state.read_replay(key)
                if msg.require_existing_session or msg.session_generation is not None
                else await self.sessions.state.get_replay(key))
        if msg.require_existing_session and session is None:
            raise RuntimeError("required session is not active")
        if session is None or (msg.session_generation is not None and session.generation != msg.session_generation):
            raise RuntimeError("required session generation was replaced")
        if delivery is None:
            delivery = self.turn_delivery_factory.create(msg, key)
        elif delivery.session_key != key:
            raise ValueError("turn delivery session does not match the processing session")
        ctx = TurnContext(msg=msg, session=session, session_key=key, turn_id=f"{key}:{time.time_ns()}",
            runtime=runtime, kind=kind, delivery=delivery,
            original_user_text=(None if kind is TurnKind.SYSTEM or turn_continuation.internal_continuation_inbound(msg.metadata) else msg.content),
            turn_wall_started_at=time.time(), events=output_events(default=delivery.events, on_progress=on_progress,
            on_stream=on_stream, on_stream_end=on_stream_end), streaming=on_stream is not None or delivery.streaming,
            on_runtime_admitted=on_runtime_admitted, pending_queue=pending_queue, ephemeral=ephemeral,
            commit_session=commit_session, run_extra_hooks_for_ephemeral=run_extra_hooks_for_ephemeral,
            hooks=list(hooks or []), hook_factories=list(hook_factories or []), tools=tools,
            attributes=dict(attributes or {}))
        if ctx.streaming:
            publish, segment_streamed_content = ctx.events.publish, False
            async def track_output(event: AgentEvent) -> None:
                nonlocal segment_streamed_content
                if isinstance(event, StreamDeltaEvent) and event.content:
                    segment_streamed_content = True
                elif isinstance(event, StreamEndEvent):
                    ctx.streamed_content, segment_streamed_content = segment_streamed_content, False
                if publish is not None:
                    await publish(event)
            ctx.events = EventSink(track_output, ctx.events.accepts)
        try:
            response = await self._execute_turn(ctx)
        except Exception:
            # A stream cleanup error during a user stop is still cancellation.
            if task_is_cancelling():
                raise asyncio.CancelledError() from None
            await self._report_execution_failure(ctx, "exception")
            raise
        if ctx.execution_failure:
            await self._report_execution_failure(ctx, ctx.execution_failure)
        return response

    async def _report_execution_failure(self, ctx: TurnContext, reason: str) -> None:
        if self.execution_policy is None or ctx.ephemeral or not ctx.commit_session or not ctx.session.policy.persist:
            return
        context = RuntimeEventContext(channel=ctx.delivery.route.channel, chat_id=ctx.delivery.route.chat_id,
            session_key=ctx.session_key, session_generation=ctx.session.generation, metadata=dict(ctx.msg.metadata))
        try:
            await self.execution_policy.on_failure(context, reason)
        except Exception:
            logger.opt(exception=ctx.session.policy.log_content).error("Failed to record execution failure")

    async def _execute_turn(self, ctx: TurnContext) -> OutboundMessage | None:
        with logger.contextualize(turn_id=ctx.turn_id, session_key=ctx.session_key):
            await self._run_turn_stage(ctx, "restore", self._restore_turn)
            await self._run_turn_stage(ctx, "compact", self._compact_session)
            if await self._run_turn_stage(ctx, "command", self._dispatch_command):
                self._log_turn_completion(ctx, outcome="command")
                return ctx.outbound
            scope = await self._resolve_workspace_scope(channel=ctx.delivery.route.channel,
                message_metadata=ctx.msg.metadata, session=ctx.session)
            with self.context.prompt_scope(scope.project_path):
                await self._run_turn_stage(ctx, "build", partial(self._build_turn, scope=scope))
                try:
                    await self._run_turn_stage(ctx, "run", self._run_turn)
                except (ArchiveError, ContextWindowExceededError):
                    if ctx.commit_session and not ctx.ephemeral:
                        failed = await self.sessions.state.read(ctx.session_key)
                        if (failed is not None and failed.generation == ctx.session.generation) and (restore_runtime_checkpoint(failed) or restore_pending_interruption(failed)):
                            await self.sessions.state.finish_turn(failed)
                    raise
            await self._run_turn_stage(ctx, "save", self._persist_turn)
            await self._run_turn_stage(ctx, "respond", self._prepare_outbound)
            self.subagents.complete_turn(ctx.msg, final_content=ctx.final_content, stop_reason=ctx.stop_reason,
                error=(ctx.failure_error_kind if ctx.msg.metadata.get(BACKGROUND_CHECK_META) else None) or ctx.failure_message)
            self._log_turn_completion(ctx)
            return ctx.outbound

    async def _run_turn_stage(self, ctx: TurnContext, name: str,
        handler: Callable[[TurnContext], Awaitable[_T]]) -> _T:
        started_at = time.perf_counter()
        try:
            result = await handler(ctx)
        except Exception:
            duration_ms = (time.perf_counter() - started_at) * 1000
            log_content = self._should_log_content(ctx.session, ephemeral=ctx.ephemeral)
            logger.opt(exception=log_content).bind(event="turn_stage", stage=name, outcome="error",
                duration_ms=round(duration_ms, 1)).error("Stage {} failed after {:.1f}ms", name, duration_ms)
            raise
        duration_ms = (time.perf_counter() - started_at) * 1000
        logger.bind(event="turn_stage", stage=name, outcome="success", duration_ms=round(duration_ms, 1),
            ).debug("Stage {} completed in {:.1f}ms", name, duration_ms)
        return result

    def _log_turn_completion(self, ctx: TurnContext, *, outcome: str | None = None) -> None:
        duration_ms = (ctx.turn_latency_ms if ctx.turn_latency_ms is not None
            else max(0, round((time.time() - ctx.turn_wall_started_at) * 1000)))
        provider = ctx.runtime.provider.provider_name if ctx.runtime is not None else None
        model = ctx.runtime.model if ctx.runtime is not None else None
        response_preview = ((f"{ctx.final_content[:120]}..." if len(ctx.final_content) > 120 else ctx.final_content) if ctx.kind is TurnKind.USER and self._should_log_content(ctx.session,
            ephemeral=ctx.ephemeral) and ctx.final_content is not None else "[content hidden]")
        final_outcome = outcome or ctx.stop_reason or "completed"
        logger.bind(event="turn_completed", outcome=final_outcome, duration_ms=duration_ms,
            provider=provider, model=model, channel=ctx.msg.channel, chat_id=ctx.msg.chat_id).info(
            "Turn completed channel={} chat_id={} outcome={} duration_ms={} provider={} model={} response={}",
            ctx.msg.channel, ctx.msg.chat_id, final_outcome, duration_ms, provider or "-", model or "-", response_preview)

    async def _restore_turn(self, ctx: TurnContext) -> None:
        msg, session = ctx.msg, ctx.session
        if ctx.kind is TurnKind.USER and msg.media:
            new_content, image_paths = reference_non_image_attachments(msg.content, msg.media)
            msg = ctx.msg = dataclasses.replace(msg, content=new_content, media=image_paths)
        await ctx.delivery.bind_session_generation(session.generation)
        ctx.ephemeral = ctx.ephemeral or not session.policy.persist
        ctx.tools = self._session_tools(ctx.tools, session)
        if ctx.kind is TurnKind.SYSTEM:
            logger.info("Processing system message from {}", msg.sender_id)
        elif self._should_log_content(session, ephemeral=ctx.ephemeral):
            logger.info("Processing message from {}:{}: {}", msg.channel, msg.sender_id,
                msg.content[:80] + "..." if len(msg.content) > 80 else msg.content)
        else:
            logger.info("Processing message from {}:{}: [content hidden]", msg.channel, msg.sender_id)
        if ctx.original_user_text is not None and msg.channel not in {"cli", "system"}:
            ctx.delivery.remember_session_route(session.metadata)
        await ctx.delivery.started()
        if ctx.kind is TurnKind.USER:
            self.workspace_scopes.persist_message_scope(session, msg)
        if restore_runtime_checkpoint(session) and ctx.commit_session:
            await self.sessions.state.restore_interruption(session)
        if RECOVERY_INBOUND_METADATA_KEY not in msg.metadata and restore_pending_interruption(session) and ctx.commit_session:
            await self.sessions.state.restore_interruption(session)

    async def _compact_session(self, ctx: TurnContext) -> None:
        if not ctx.commit_session:
            return
        ctx.pending_summary = await self.auto_compact.prepare_session(ctx.session, ctx.session_key)

    async def _dispatch_command(self, ctx: TurnContext) -> bool:
        if ctx.kind is TurnKind.SYSTEM or ctx.msg.channel == "system":
            return False
        session = ctx.session
        raw = command_text(ctx.msg)
        cmd_ctx = CommandContext(msg=ctx.msg, session=session, key=ctx.session_key, raw=raw, loop=self,
            runtime=ctx.runtime, is_user_turn=ctx.original_user_text is not None)
        command_matched = self.commands.command_name(raw) is not None
        result = await self.commands.dispatch(cmd_ctx)
        if isinstance(result, CommandExpansion):
            result = await self._prepare_command_expansion(cmd_ctx, result)
        if isinstance(result, InboundMessage):
            ctx.msg = result
            result = None
            command_matched = False
        if result is not None:
            ctx.outbound = result
            ctx.delivery.after_command_reply = cmd_ctx.after_reply
            if cmd_ctx.rebind_session_generation:
                current = await self.sessions.state.get_header(ctx.session_key)
                await ctx.delivery.bind_session_generation(current.generation)
            if cmd_ctx.record_exchange and ctx.commit_session:
                ctx.input_persisted_early = await self._persist_user_message_early(ctx.msg, session, _command=True)
                session.add_message("assistant", message_text(result), _command=True)
                turn_persistence.clear_pending_user_turn(session)
                await self.sessions.state.prepare_input(session)
                if not ctx.ephemeral:
                    await self.runtime_event_publisher.session_turn_persisted(ctx.msg, ctx.session_key,
                        turn_id=ctx.turn_id, attributes=ctx.attributes)
            return True
        return command_matched

    async def _build_turn(self, ctx: TurnContext, *, scope: WorkspaceScope) -> None:
        session = ctx.session
        if (runtime := ctx.runtime) is None:
            runtime = ctx.runtime = await self.runtime_for_session(
                session, input_metadata=ctx.msg.metadata if ctx.kind is TurnKind.USER else None)
        if ctx.on_runtime_admitted is not None:
            await ctx.on_runtime_admitted(runtime)
        positions: list[int] = []
        ctx.history, ctx.recovered_batch = await self.runner.prepare_prompt(
            session.get_turn_history, extend_to_user=False, positions=positions)
        ctx.history_positions = tuple(positions)
        stored_state = session.provider_state
        await ctx.delivery.runtime_admitted(runtime)
        is_internal_cont = turn_continuation.internal_continuation_inbound(ctx.msg.metadata)
        origin: RequestOrigin = {"message_id": ctx.msg.metadata.get("message_id"),
            "turn_id": ctx.delivery.route.turn_id or ctx.turn_id}
        if is_internal_cont:
            origin = request_origin_from_metadata(ctx.msg.metadata) or origin
        if origin != request_origin_from_metadata(session.metadata):
            session.metadata[REQUEST_ORIGIN_METADATA_KEY] = origin
            if ctx.original_user_text is None:
                await self.sessions.state.update_metadata(session.key, {REQUEST_ORIGIN_METADATA_KEY: origin},
                    expected_generation=session.generation)
        ctx.request_context = RequestContext(channel=ctx.delivery.route.channel, chat_id=ctx.delivery.route.chat_id,
            message_id=origin["message_id"], session_key=ctx.session_key, session_generation=session.generation,
            original_user_text=ctx.original_user_text, runtime=ctx.runtime, metadata=dict(ctx.msg.metadata),
            attributes=dict(ctx.attributes), sender_id=ctx.msg.sender_id, turn_id=origin["turn_id"],
            workspace=scope.project_path, workspace_scope=scope,
            log_content=session.policy.log_content and not ctx.ephemeral,
            persist_session=session.policy.persist and not ctx.ephemeral, can_receive_background_results=self._running)
        if ctx.kind is TurnKind.USER:
            ctx.runtime_context_blocks = await self._resolve_runtime_context_for_request(
                ctx.request_context, self._session_tools(ctx.tools, session), include_memory=session.policy.persist)
        staged_provider_state = False
        if stored_state is not None and runtime.provider.can_resume_conversation_state(stored_state, runtime.model):
            current_provider_message = await self.runner.prepare_prompt(self.context.build_current_message,
                ctx.msg.content, media=ctx.msg.media if ctx.kind is TurnKind.USER else None,
                runtime_context_blocks=ctx.runtime_context_blocks, include_memory=session.policy.persist,
                has_cron=self._session_tools(ctx.tools, session).has("cron"), expand_explicit_skills=False)
            ctx.provider_state = stored_state.with_pending_messages([*stored_state.pending_messages, current_provider_message])
            if self._should_retain_session_state(session, ephemeral=ctx.ephemeral, commit_session=ctx.commit_session) and ctx.kind is TurnKind.USER:
                session.provider_state = ctx.provider_state
                staged_provider_state = True
        elif stored_state is not None:
            session.provider_state = None
        if ctx.kind is TurnKind.USER and ctx.commit_session:
            ctx.input_persisted_early = await self._persist_user_message_early(
                ctx.msg, session, runtime_context_blocks=ctx.runtime_context_blocks)
            if staged_provider_state and not ctx.input_persisted_early:
                session.provider_state = stored_state
        if not session.persisted and ctx.commit_session:
            await self.sessions.state.prepare_input(session)
        ctx.transcript_input = TranscriptInput(history=ctx.history, history_positions=ctx.history_positions,
            recovered_batch=ctx.recovered_batch, current_message=ctx.msg.content,
            media=ctx.msg.media if ctx.kind is TurnKind.USER else None, session_summary=ctx.pending_summary,
            runtime_context_blocks=ctx.runtime_context_blocks,
            input_metadata=None if is_internal_cont else input_history_metadata(ctx.msg),
            expand_explicit_skills=ctx.original_user_text is not None)

    async def _run_turn(self, ctx: TurnContext) -> None:
        runtime = ctx.require_runtime()
        ctx.run_started_at = time.time()
        await ctx.delivery.running(started_at=ctx.run_started_at)
        assert ctx.transcript_input is not None
        result = await self._run_agent_loop(ctx.transcript_input, runtime=runtime, streaming=ctx.streaming,
            session=ctx.session, pending_queue=ctx.pending_queue, ephemeral=ctx.ephemeral,
            run_extra_hooks_for_ephemeral=ctx.run_extra_hooks_for_ephemeral, hooks=ctx.hooks,
            hook_factories=ctx.hook_factories, tools=ctx.tools, request_context=ctx.request_context,
            provider_state=ctx.provider_state, initial_message=ctx.msg,
            input_persisted_early=ctx.input_persisted_early, events=ctx.events, commit_session=ctx.commit_session)
        ctx.final_content = result.final_content
        ctx.all_messages = result.messages
        ctx.summary_checkpoint = result.summary_checkpoint
        ctx.provider_compaction_applied = result.provider_compaction_applied
        if not ctx.ephemeral and result.usage is not None:
            ctx.session.metadata["_archive_input_digest"] = result.archive_input_digest
        ctx.stop_reason = result.stop_reason
        ctx.execution_failure = result.terminal_failure
        ctx.failure_error_kind = result.failure_error_kind
        ctx.failure_message = result.error
        ctx.suppress_response = result.reply_delivered
        ctx.usage = result.usage
        ctx.delivery.record_usage(result.round_usages)

    async def _persist_turn(self, ctx: TurnContext) -> None:
        session = ctx.session
        latency_started_at = (ctx.run_started_at
            if ctx.kind is TurnKind.SYSTEM or turn_continuation.internal_continuation_inbound(ctx.msg.metadata)
            else ctx.turn_wall_started_at)
        ctx.turn_latency_ms = max(0, int((time.time() - latency_started_at) * 1000))
        ctx.delivery.record_latency(ctx.turn_latency_ms)
        assert ctx.transcript_input is not None
        ctx.save_skip = turn_continuation.save_skip_for_turn(message_metadata=ctx.msg.metadata,
            initial_message_count=ctx.transcript_input.message_count, input_persisted_early=ctx.input_persisted_early)
        if ctx.usage is not None and not ctx.ephemeral:
            usage = (dataclasses.replace(ctx.usage, context_tokens=None)
                if ctx.provider_compaction_applied and ctx.summary_checkpoint is not None else ctx.usage)
            session.metadata["_last_usage"] = usage.to_dict()
        if ctx.kind is TurnKind.USER and not ctx.ephemeral:
            turn_continuation.record_iteration_limit(session.metadata, ctx.stop_reason)
        summary = None if ctx.ephemeral else ctx.summary_checkpoint
        if summary and summary.transcript_boundary < ctx.transcript_input.message_count - 1:
            summary = None
        await shield_and_drain(asyncio.to_thread(self._save_turn, session, ctx.all_messages, ctx.save_skip,
            turn_latency_ms=ctx.turn_latency_ms, summary_checkpoint=summary,
            input_persisted_early=ctx.input_persisted_early, store_images=ctx.commit_session))
        if (not ctx.ephemeral and ctx.provider_compaction_applied and ctx.summary_checkpoint is not None):
            session.provider_state = None
        turn_persistence.clear_pending_user_turn(session)
        turn_persistence.clear_runtime_checkpoint(session)
        if ctx.commit_session:
            await self.sessions.state.finish_turn(session)
        if not ctx.ephemeral:
            await self.runtime_event_publisher.session_turn_persisted(ctx.msg, ctx.session_key,
                turn_id=ctx.turn_id, attributes=ctx.attributes)

    async def _prepare_outbound(self, ctx: TurnContext) -> None:
        failure = ctx.delivery.record_stop_reason(ctx.stop_reason,
            failure_error_kind=ctx.failure_error_kind, failure_message=ctx.failure_message)
        if ctx.suppress_response or ctx.delivery.is_silent_route:
            ctx.outbound = None
            return
        if failure:
            ctx.outbound = ctx.delivery.failure_response(failure)
        elif ctx.kind is TurnKind.SYSTEM:
            ctx.outbound = ctx.delivery.background_response(ctx.final_content,
                streamed=ctx.streamed_content, latency_ms=ctx.turn_latency_ms)
            return
        else:
            ctx.outbound = ctx.delivery.user_response(cast(str, ctx.final_content),
                streamed=ctx.streamed_content, latency_ms=ctx.turn_latency_ms)
        if ctx.ephemeral:
            ctx.outbound.metadata["_stop_reason"] = ctx.stop_reason

    async def _run_agent_loop(self, transcript_input: TranscriptInput, events: EventSink = NO_EVENTS,
        streaming: bool = False, *, runtime: LLMRuntime, session: Session | None = None,
        pending_queue: asyncio.Queue[InboundMessage] | None = None, ephemeral: bool = False,
        run_extra_hooks_for_ephemeral: bool = False, hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None, tools: ToolRegistry | None = None,
        request_context: RequestContext | None = None, provider_state: ProviderConversationState | None = None,
        initial_message: InboundMessage | None = None, input_persisted_early: bool = False,
        commit_session: bool = True) -> AgentRunResult:
        ephemeral = ephemeral or (session is not None and not session.policy.persist)
        request_ctx = request_context or RequestContext(channel="cli", chat_id="direct",
            session_key=session.key if session is not None else None, runtime=runtime,
            can_receive_background_results=self._running)
        effective_scope = request_ctx.workspace_scope or await self._resolve_workspace_scope(
            channel=request_ctx.channel, message_metadata=request_ctx.metadata, session=session)
        workspace = effective_scope.project_path if request_context is None else request_ctx.workspace
        session_generation = session.generation if session is not None else request_ctx.session_generation
        log_content = request_ctx.log_content and self._should_log_content(session, ephemeral=ephemeral)
        persist_session = request_ctx.persist_session and not ephemeral and (session is None or session.policy.persist)
        if (request_ctx.workspace != workspace or request_ctx.workspace_scope != effective_scope
            or request_ctx.session_generation != session_generation or request_ctx.log_content != log_content
            or request_ctx.persist_session != persist_session or pending_queue is not None):
            request_ctx = dataclasses.replace(request_ctx, workspace=workspace, workspace_scope=effective_scope,
                session_generation=session_generation, log_content=log_content, persist_session=persist_session,
                inbox_empty=pending_queue.empty if pending_queue is not None else None)
        active_session_key = session.key if session else request_ctx.session_key
        consolidation_session_key = active_session_key or "agent:transient"
        request_metadata = request_ctx.metadata
        foreground = (request_ctx.channel != "subagent"
            and not (request_metadata.get(SUBAGENT_RUN_META) or request_metadata.get(BACKGROUND_CHECK_META))
            and not (active_session_key is not None and is_internal_session(active_session_key)))
        settings = self.settings_store.current
        effective_tools = tool_view(self._session_tools(tools, session),
            disabled=frozenset() if foreground else frozenset({"clock"}))
        include_memory = session is None or session.policy.persist
        retain_session_state = self._should_retain_session_state(session, ephemeral=ephemeral, commit_session=commit_session)
        with ExitStack() as stack:
            stack.callback(reset_file_states, bind_file_states(self._file_state_store.for_session(active_session_key)))
            stack.callback(reset_request_context, bind_request_context(request_ctx))
            stack.callback(reset_workspace_scope, bind_workspace_scope(effective_scope))
            stack.enter_context(self.context.prompt_scope(effective_scope.project_path))
            if not include_memory:
                stack.enter_context(exclude_file_paths(*self.context.private_memory_paths()))
                if not effective_tools.has("cron"):
                    stack.enter_context(exclude_file_paths(
                        self.workspace / "HEARTBEAT.md", self.workspace / "heartbeat.md", writes_only=True))
            execution_scope: ExecutionScope | None = None
            if self.execution_policy is not None:
                execution_scope = stack.enter_context(self.execution_policy.scope(
                    active_session_key, session_generation, persistent=request_ctx.persist_session))
                if initial_message is not None:
                    execution_scope.consume_inputs((initial_message,))
            base_builder = partial(self.context.build_transcript, channel=request_ctx.channel,
                workspace=effective_scope.project_path, include_memory=include_memory,
                has_cron=effective_tools.has("cron"), mcp_servers=mcp_server_directory(effective_tools))
            hidden_marker = (internal_continuation_meta()
                if initial_message is not None and turn_continuation.internal_continuation_inbound(initial_message.metadata)
                else initial_message.metadata.get(HIDDEN_HISTORY_META) if initial_message is not None else None)
            def build_with_hidden_marker(transcript: TranscriptInput) -> list[dict[str, Any]]:
                messages = base_builder(transcript)
                if transcript.current_message is not None:
                    messages[-1][HIDDEN_HISTORY_META] = hidden_marker
                return messages
            transcript_builder: Callable[[TranscriptInput], list[dict[str, Any]]] = (
                base_builder if hidden_marker is None else build_with_hidden_marker)
            pending_inputs = PendingInputs(queue=pending_queue, prepare=partial(self._prepare_injected_input,
                request=request_ctx, runtime=runtime, session=session, tools=effective_tools),
                consume=execution_scope.consume_inputs if execution_scope is not None else None,
                turn_only=self.subagents.task_inbox(request_ctx)) if pending_queue is not None else None
            hook = build_agent_turn_hook(AgentTurnHookSpec(events=events, streaming=streaming,
                channel=request_ctx.channel, chat_id=request_ctx.chat_id, message_id=request_ctx.message_id,
                metadata=request_metadata, attributes=dict(request_ctx.attributes),
                session_key=active_session_key, workspace=effective_scope.project_path,
                registered_hook_factories=self._hook_factories, turn_hook_factories=hook_factories or [],
                registered_hooks=self._extra_hooks, turn_hooks=hooks or [], ephemeral=ephemeral,
                run_extra_hooks_for_ephemeral=run_extra_hooks_for_ephemeral, log_content=request_ctx.log_content))
            tool_definitions = effective_tools.get_definitions()
            history_positions = list(transcript_input.history_positions)
            if not history_positions and transcript_input.history and session is not None and retain_session_state:
                await self.runner.prepare_prompt(session.get_turn_history, extend_to_user=False, positions=history_positions)
            async def checkpoint_turn(payload: AgentCheckpoint) -> None:
                assert session is not None
                summary = payload.get("summary_checkpoint")
                historical = turn_persistence.is_historical_summary(summary, transcript_input.message_count)
                has_provider_state = "provider_state" in payload
                public_payload = await shield_and_drain(asyncio.to_thread(turn_persistence.build_runtime_checkpoint_payload,
                    session.key, session.policy, payload, preceding_messages=payload["preceding_messages"],
                    initial_message_count=transcript_input.message_count, input_persisted_early=input_persisted_early,
                    summary=summary, historical=historical, has_provider_state=has_provider_state,
                    now_fn=datetime.now))
                previous_state = session.provider_state
                if has_provider_state:
                    session.provider_state = payload["provider_state"]
                try:
                    if summary and historical:
                        insert_at = await asyncio.to_thread(session.commit_history_summary, summary, history_positions)
                        session.metadata[RUNTIME_CHECKPOINT_KEY] = public_payload
                        await self.sessions.state.prepare_input(session)
                        for i, position in enumerate(history_positions):
                            if position >= insert_at:
                                history_positions[i] += 1
                    else:
                        await self._set_runtime_checkpoint(session, public_payload)
                except BaseException:
                    session.provider_state = previous_state
                    raise
                types = getattr(self.sessions, "types", None)
                if summary and (True if types is None else bool(types.public_history(session.metadata))):
                    await self.consolidator.append_summary(session, summary.summary)
            result = await self.runner.run(AgentRunSpec(initial_messages=None, reply_target=((request_ctx.channel,
                request_ctx.chat_id) if initial_message is not None and (initial_message.is_user_input or DELIVERY_RUN_META in initial_message.metadata) else None),
                tools=effective_tools, turn_clock=TurnClock() if foreground else None, runtime=runtime,
                max_iterations=settings.max_tool_iterations, max_tool_result_chars=settings.max_tool_result_chars,
                transcript_input=transcript_input, transcript_builder=transcript_builder, hook=hook,
                concurrent_tools=True, workspace=None if ephemeral else effective_scope.project_path,
                session_key=session.key if session else None, provider_retry_mode=settings.provider_retry_mode,
                checkpoint_callback=checkpoint_turn if session is not None and retain_session_state else None,
                consolidate_history=partial(self.consolidator.summarize_history, runtime=runtime,
                session_key=consolidation_session_key, tools=tool_definitions,
                saved_session=session if retain_session_state else None),
                consolidate_provider_compaction=partial(self.consolidator.summarize_provider_compaction,
                runtime=runtime, session_key=consolidation_session_key, tools=tool_definitions, persist=False),
                injection_callback=pending_inputs.drain if pending_inputs is not None else None,
                terminal_injection_callback=pending_inputs.drain if pending_inputs is not None else None,
                continuation_callback=execution_scope.continuation_prompt if execution_scope is not None else None,
                provider_state=provider_state, llm_usage_source=source_from_request(active_session_key,
                channel=request_ctx.channel, metadata=request_metadata), events=events))
        if session is not None and retain_session_state:
            session.provider_state = result.provider_state
        if result.stop_reason == "max_iterations":
            logger.warning("Max iterations ({}) reached", settings.max_tool_iterations)
        if result.stop_reason == "max_iterations" or result.pending_stream_content is not None:
            if events.publish is not None and streaming and not result.reply_delivered:
                await events.publish(StreamDeltaEvent(
                    content=result.pending_stream_content if result.pending_stream_content is not None else result.final_content or ""))
                await events.publish(StreamEndEvent())
        elif result.stop_reason == "error":
            logger.error("LLM returned error: {}",
                (result.error or result.failure_error_kind or "unknown")[:200] if request_ctx.log_content else "[content hidden]")
        return result

    async def _resolve_runtime_context_for_request(self, request: RequestContext, tools: ToolRegistry, *,
        include_memory: bool) -> list[RuntimeContextBlock]:
        with nullcontext() if current_request_context() is not None else request_context(request):
            tool_providers = tool_view(tools).get_runtime_context_providers()
        blocks = runtime_context_blocks_from_metadata(request.metadata)
        blocks.extend(await resolve_runtime_context([*tool_providers, *self._runtime_context_providers], request))
        text = request.original_user_text or ""
        skill_context = (await self.runner.prepare_prompt(self.context.build_explicit_skill_context, text,
            include_memory=include_memory, has_cron=tools.has("cron")) if "$" in text else None)
        if skill_context is not None and skill_context not in blocks:
            blocks.append(skill_context)
        return blocks

    def _can_inject_message(self, msg: InboundMessage) -> bool:
        return False if turn_continuation.internal_continuation_inbound(msg.metadata) else msg.channel == 'system' or not self.commands.is_dispatchable_command(command_text(msg))

    async def _prepare_injected_input(self, message: InboundMessage, *, request: RequestContext,
        runtime: LLMRuntime, session: Session | None, tools: ToolRegistry) -> dict[str, Any] | None:
        if session is not None and message.session_generation not in (None, session.generation) or not self._can_inject_message(message):
            return None
        metadata = message.metadata
        needs_route_check = message.is_user_input or DELIVERY_RUN_META in metadata
        active_session_key = session.key if session is not None else request.session_key
        route = None
        scope: WorkspaceScope | None = None
        if needs_route_check:
            route = self.turn_delivery_factory.input_route(message, active_session_key or message.session_key)
            if (route.channel, route.chat_id) != (request.channel, request.chat_id) or (
                (DELIVERY_RUN_META in metadata or DELIVERY_RUN_META in request.metadata)
                and notification_metadata(route.channel, route.metadata, scheduled=True)
                != notification_metadata(request.channel, request.metadata, scheduled=True)):
                return None
            if message.is_user_input:
                scope = await self._resolve_workspace_scope(channel=route.channel, message_metadata=metadata, session=session)
                if scope != request.workspace_scope:
                    return None
        content, image_paths = message.content, message.media or None
        if image_paths:
            content, image_paths = reference_non_image_attachments(content, image_paths)
            image_paths = image_paths or None
        user_content = (await self.runner.prepare_prompt(self.context.build_user_content, content, image_paths=image_paths)
            if image_paths else content)
        row: dict[str, Any] = {"role": "user", "content": user_content, "_meta": input_history_metadata(message)}
        if image_paths:
            row["_meta"]["media"] = image_paths
        if HIDDEN_HISTORY_META in metadata:
            row[HIDDEN_HISTORY_META] = metadata[HIDDEN_HISTORY_META]
        if needs_route_check:
            assert route is not None
            if not message.is_user_input:
                if is_scheduled_result(metadata):
                    request.metadata[CRON_REPORT_META] = True
                return row
            assert scope is not None
            pending_request = RequestContext(channel=route.channel, chat_id=route.chat_id,
                message_id=metadata.get("message_id"), session_key=active_session_key,
                session_generation=session.generation if session is not None else None,
                original_user_text=message.content, runtime=runtime, metadata=dict(metadata),
                attributes=dict(request.attributes), sender_id=message.sender_id, turn_id=request.turn_id,
                workspace=scope.project_path, workspace_scope=request.workspace_scope,
                log_content=request.log_content, persist_session=request.persist_session)
            blocks = await self._resolve_runtime_context_for_request(
                pending_request, tools, include_memory=session is None or session.policy.persist)
            row["content"], runtime_marker = append_runtime_context(row["content"], blocks)
            if runtime_marker is not None:
                row["_meta"][RUNTIME_CONTEXT_MESSAGE_META] = runtime_marker
        if isinstance(followup_id := metadata.get(PENDING_FOLLOWUP_ID_KEY), str) and followup_id:
            row[PENDING_FOLLOWUP_ID_KEY] = followup_id
        return row

    async def _persist_user_message_early(self, msg: InboundMessage, session: Session,
        runtime_context_blocks: list[RuntimeContextBlock] | None = None, **kwargs: Any) -> bool:
        if not turn_continuation.should_persist_user_message(msg.metadata):
            return False
        media_paths = [path for path in msg.media if path]
        if not (msg.content.strip() or media_paths or runtime_context_blocks):
            return False
        extra = (input_history_metadata(msg) | ({"media": list(media_paths)} if media_paths else {})
            | agent_context.session_extra(msg.metadata) | kwargs)
        if HIDDEN_HISTORY_META in msg.metadata:
            extra[HIDDEN_HISTORY_META] = msg.metadata[HIDDEN_HISTORY_META]
        user_content = (await self.runner.prepare_prompt(self.context.build_user_content, msg.content, image_paths=media_paths)
            if media_paths else msg.content)
        if isinstance(user_content, list):
            user_content = await shield_and_drain(asyncio.to_thread(
                persist_user_image_blocks, user_content, store_images=session.policy.persist))
        content, runtime_context_meta = append_runtime_context(user_content, runtime_context_blocks or ())
        if runtime_context_meta is not None:
            extra[RUNTIME_CONTEXT_HISTORY_META] = runtime_context_meta
        if INBOUND_META_MODEL_OPTIONS in msg.metadata:
            selection = SessionModelPreset.from_metadata(session.metadata)
            for key in SESSION_MODEL_KEYS:
                session.metadata.pop(key, None)
            session.metadata.update(SessionModelPreset(selection.base_preset,
                ModelOptions.parse(msg.metadata[INBOUND_META_MODEL_OPTIONS])).metadata_update())
        session.add_message("user", content, **extra)
        turn_persistence.mark_pending_user_turn(session)
        if isinstance(followup_id := msg.metadata.get(PENDING_FOLLOWUP_ID_KEY), str) and followup_id:
            session.consumed_followup_ids |= {followup_id}
        await self.sessions.state.prepare_input(session)
        return True

    def _save_turn(self, session: Session, messages: list[dict[str, Any]], skip: int, *,
        turn_latency_ms: int | None = None, summary_checkpoint: SessionSummaryCheckpoint | None = None,
        input_persisted_early: bool = False, store_images: bool = True) -> None:
        turn_persistence.save_turn(session, messages, skip, turn_latency_ms=turn_latency_ms,
            summary_checkpoint=summary_checkpoint, input_persisted_early=input_persisted_early,
            store_images=store_images, now_fn=datetime.now)

    async def _set_runtime_checkpoint(self, session: Session, payload: dict[str, Any]) -> None:
        await self.sessions.state.checkpoint_view(session, payload)
