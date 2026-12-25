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
from nanobot.agent.automation_turns import AutomationTurnCoordinator, AutomationTurnError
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
from nanobot.agent.subagent import (
    SUBAGENT_RUN_META,
    SubagentControlError,
    SubagentRecord,
    SubagentService,
)
from nanobot.agent.tools.ask_user import AskUserTool, PendingQuestion, with_ask_user_tool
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
from nanobot.agent.turn_delivery import (
    TurnDelivery,
    TurnDeliveryFactory,
)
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
from nanobot.bus.outbound_events import (
    SessionUpdatedEvent,
    StreamDeltaEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext
from nanobot.channels.notification_routes import TurnRoute, notification_metadata
from nanobot.command import CommandContext, CommandRouter
from nanobot.command.builtin import register_core_commands
from nanobot.command.results import as_text_message, message_text
from nanobot.command.router import CommandExpansion, command_text
from nanobot.config.live_settings import SettingsSnapshot, SettingsStore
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
from nanobot.session.goal_state import explicit_goal_requested, sustained_goal_active
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, internal_continuation_meta
from nanobot.session.image_attachments import persist_user_image_blocks
from nanobot.session.keys import is_internal_session
from nanobot.session.manager import SESSION_CACHE_MAX_SIZE, Session, SessionManager, SessionPolicy
from nanobot.session.message_metadata import input_history_metadata
from nanobot.session.model_selection import (
    SESSION_MODEL_KEYS,
    SessionModelPreset,
)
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
from nanobot.session.summary import (
    RecoveredToolBatch,
    SessionSummary,
    SessionSummaryCheckpoint,
)
from nanobot.triggers.local_session_turns import local_trigger, local_trigger_history
from nanobot.utils.cancellation import shield_and_drain, task_is_cancelling
from nanobot.utils.document import reference_non_image_attachments
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.progress_events import output_events
from nanobot.webui.metadata import WEBUI_SESSION_TOOLS_METADATA_KEY, WEBUI_TURN_METADATA_KEY
from nanobot.webui.session_identity import is_webui_session_key

if TYPE_CHECKING:
    from nanobot.config.schema import Config
    from nanobot.cron.service import CronService
    from nanobot.triggers.local_store import LocalTriggerStore

_T = TypeVar("_T")


def _prompt_scope_metadata(metadata: Mapping[str, Any]) -> dict[str, Any]:
    key = WORKSPACE_SCOPE_METADATA_KEY
    return {key: deepcopy(metadata[key])} if key in metadata else {}


def _extract_completed_turn_messages(checkpoint: object) -> list[dict[str, Any]]:
    if not isinstance(checkpoint, Mapping):
        return []
    data = cast(Mapping[str, object], checkpoint)
    messages: list[dict[str, Any]] = []
    raw_preceding = data.get("preceding_messages")
    if isinstance(raw_preceding, list):
        for item in cast(list[object], raw_preceding):
            if isinstance(item, dict):
                messages.append(deepcopy(cast(dict[str, Any], item)))
    phase = data.get("phase")
    assistant = data.get("assistant_message")
    completed = data.get("completed_tool_results")
    pending = data.get("pending_tool_calls")
    if (
        phase == "tools_completed"
        and isinstance(assistant, dict)
        and isinstance(completed, list)
        and not pending
        and not any(
            isinstance(row, dict) and cast(dict[str, object], row).get("_recovery_interrupted") is True
            for row in cast(list[object], completed)
        )
    ):
        messages.append(deepcopy(cast(dict[str, Any], assistant)))
        for row in cast(list[object], completed):
            if isinstance(row, dict):
                messages.append(deepcopy(cast(dict[str, Any], row)))
    return messages


def _copy_tool_registry(source: ToolRegistry) -> ToolRegistry:
    copied = ToolRegistry()
    copied.disabled_names = source.disabled_names
    for name in source.tool_names:
        if (tool := source.get(name)) is not None:
            copied.register(tool)
    return copied


class _SwitchableEventSink:
    def __init__(self, target: EventSink) -> None:
        self._target = target

    def switch(self, target: EventSink) -> None:
        self._target = target

    def accepts(self, event_type: type[AgentEvent]) -> bool:
        return self._target.accepts(event_type)

    async def publish(self, event: AgentEvent) -> None:
        target = self._target
        if target.publish is not None and target.accepts(type(event)):
            await target.publish(event)

    def as_sink(self) -> EventSink:
        return EventSink(self.publish, self.accepts)


@dataclass(slots=True)
class _ActiveForegroundTurn:
    session_key: str
    turn_id: str
    internal_turn_id: str
    msg: InboundMessage
    ctx: TurnContext
    switchable_events: _SwitchableEventSink
    turn_tools: ToolRegistry
    turn_followups: list[dict[str, Any]] = field(default_factory=list)
    turn_task: asyncio.Task[OutboundMessage | None] | None = None
    scope: WorkspaceScope | None = None
    latest_checkpoint: dict[str, Any] | None = None
    backgrounding: bool = False
    detached: bool = False
    committing_foreground: bool = False
    detached_task_id: str | None = None
    detached_child_key: str | None = None
    detached_child_generation: str | None = None
    detached_record: SubagentRecord | None = None
    handoff_record: SubagentRecord | None = None
    handoff_future: asyncio.Future[SubagentRecord] | None = None
    handoff_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    run_ready: asyncio.Event = field(default_factory=asyncio.Event)
    detached_event: asyncio.Event = field(default_factory=asyncio.Event)
    lock_released: asyncio.Event = field(default_factory=asyncio.Event)

    def resolve_handoff(self) -> None:
        if self.handoff_future is None or self.handoff_future.done():
            return
        if self.handoff_record is not None:
            self.handoff_future.set_result(self.handoff_record)
        else:
            self.handoff_future.set_exception(
                SubagentControlError("no active foreground turn", status_code=409),
            )

    def fail_handoff(self, exc: BaseException) -> None:
        if self.handoff_future is None or self.handoff_future.done():
            return
        self.handoff_future.set_exception(exc)


class TurnKind(Enum):
    USER = auto()
    SYSTEM = auto()


@dataclass(slots=True)
class _RunnerExecutionContext:
    settings: SettingsSnapshot
    request_ctx: RequestContext
    effective_scope: WorkspaceScope
    effective_tools: ToolRegistry
    include_memory: bool
    retain_session_state: bool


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
    question: PendingQuestion | None = None
    streamed_content: bool = False

    input_persisted_early: bool = False
    save_skip: int = 0

    outbound: OutboundMessage | None = None
    suppress_response: bool = False

    events: EventSink = NO_EVENTS
    streaming: bool = False
    on_runtime_admitted: Callable[[LLMRuntime], Awaitable[None]] | None = None

    pending_queue: asyncio.Queue[InboundMessage] | None = None
    turn_only_inbox: list[dict[str, Any]] | None = None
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
    def tool_names(self) -> list[str]:
        return self.tools.tool_names

    @property
    def exec_session_manager(self) -> ExecSessionManager:
        return self._exec_session_manager

    def __init__(
        self, *, bus: MessageBus, context_builder: ContextBuilder, runtime_resolver: ModelRuntimeResolver,
        session_manager: SessionManager, tool_registry: ToolRegistry,
        settings: AgentDefaults,
        restrict_to_workspace: bool = False,
        cron_service: CronService | None = None,
        hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        turn_delivery_factory: TurnDeliveryFactory | None = None,
        restart_mode: str = "auto",
        local_trigger_store: LocalTriggerStore | None = None,
        recovery_admission: RecoveryAdmission | None = None,
        builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter], ExecutionPolicy] | None = None,
    ):
        self.bus = bus
        self.execution_policy: ExecutionPolicy | None = None
        self._recovery_admission = recovery_admission
        if turn_delivery_factory is not None:
            if turn_delivery_factory.bus is not bus:
                raise ValueError("turn delivery factory must use the agent message bus")
            self.turn_delivery_factory = turn_delivery_factory
        else:
            self.turn_delivery_factory = TurnDeliveryFactory(bus)
        self.runtime_event_publisher = self.turn_delivery_factory.runtime_event_publisher
        self.settings_store = SettingsStore.from_defaults(settings, restart_mode=restart_mode)
        self.context = context_builder
        self.workspace = context_builder.workspace
        self.runtime_resolver = runtime_resolver
        self.cron_service = cron_service
        self.local_trigger_store = local_trigger_store
        self.restrict_to_workspace = restrict_to_workspace
        self.workspace_scopes = WorkspaceScopeResolver(
            default_workspace=self.workspace, default_restrict_to_workspace=self.restrict_to_workspace,
        )
        self._start_time = time.time()
        self._extra_hooks: list[AgentHook] = hooks or []
        self._hook_factories: list[AgentTurnHookFactory] = hook_factories or []

        self.sessions = session_manager
        self._file_state_store = FileStateStore(max_sessions=SESSION_CACHE_MAX_SIZE)
        self.sessions.set_delete_observer(self._file_state_store.discard)
        self.tools = tool_registry
        self._exec_session_manager = ExecSessionManager()
        self.runner = AgentRunner()
        self.consolidator = Consolidator(
            store=self.context.memory,
            sessions=self.sessions,
            build_messages=self._build_compaction_messages,
            get_tool_definitions=lambda: tool_view(self.tools).get_definitions(),
            resolve_prompt_context=PersistedPromptContextResolver(
                workspace_scopes=self.workspace_scopes,
            ),
        )
        self._running = False
        self._runtime_context_providers: list[RuntimeContextProvider] = []
        self._active_tasks: dict[str, set[asyncio.Task[Any]]] = {}
        self._foreground_turns: dict[str, _ActiveForegroundTurn] = {}
        self._detached_turn_tasks: set[asyncio.Task[Any]] = set()
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._close_lock = asyncio.Lock()
        self._session_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
            weakref.WeakValueDictionary()
        )
        self._pending_queues = SessionInboxes(
            bus.admission, self._get_session_lock, self._start_session_worker, self._prepare_followup,
        )
        self._preserve_inflight_turns_on_shutdown = False
        self._automation_turns = AutomationTurnCoordinator(enqueue=self._enqueue_session_message)
        self.subagents = SubagentService(
            bus=bus,
            sessions=self.sessions,
            settings_store=self.settings_store,
            enqueue_turn=self._submit_subagent_turn,
            cancel_session=self._cancel_subagent_session,
            cleanup_session_processes=self._exec_session_manager.terminate_by_owner,
            resolve_preset=self._normalize_model_preset,
            background_active_turn=self.background_active_turn,
            detach_active_turn=self.detach_active_turn_to_background,
            max_concurrent_subagents=settings.max_concurrent_subagents,
        )
        max_concurrent_requests = int(os.environ.get("NANOBOT_MAX_CONCURRENT_REQUESTS", "0"))
        self._concurrency_gate: asyncio.Semaphore | None = (
            asyncio.Semaphore(max_concurrent_requests) if max_concurrent_requests > 0 else None
        )
        self.auto_compact = AutoCompact(
            sessions=self.sessions,
            consolidator=self.consolidator,
            settings_store=self.settings_store,
            bind_events=self._idle_events,
            session_lock=self._get_session_lock,
        )
        self._idle_compact_check_interval_s = settings.idle_compact_check_interval_seconds
        self._next_idle_compact_check_at = time.monotonic()
        self._idle_compact_check_running = False
        self.commands = CommandRouter()
        register_core_commands(self.commands)
        if builtin_assembly is not None:
            self.execution_policy = builtin_assembly(self.sessions, self.bus, self.tools, self.commands)

    @classmethod
    def from_config(
        cls, config: Config, bus: MessageBus | None = None, *,
        context_builder: ContextBuilder, tool_registry: ToolRegistry,
        provider: LLMProvider | ProviderSnapshot | None = None,
        provider_snapshot_loader: Callable[..., ProviderSnapshot] | None = None,
        preset_catalog_loader: preset_helpers.PresetCatalogLoader | None = None,
        session_manager: SessionManager | None = None,
        cron_service: CronService | None = None,
        local_trigger_store: LocalTriggerStore | None = None,
        hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        turn_delivery_factory: TurnDeliveryFactory | None = None,
        recovery_admission: RecoveryAdmission | None = None,
        builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter], ExecutionPolicy] | None = None,
    ) -> AgentLoop:
        from nanobot.agent.tool_assembly import register_default_tools

        if session_manager is None:
            data_dir = config.runtime_data_dir
            session_manager = SessionManager(
                context_builder.workspace,
                sessions_root=data_dir / "sessions" if data_dir is not None else None,
            )
        runtime_resolver = ModelRuntimeResolver.from_config(
            config, provider=provider, provider_snapshot_loader=provider_snapshot_loader,
            preset_catalog_loader=preset_catalog_loader,
        )
        loop = cls(
            bus=bus if bus is not None else MessageBus(), context_builder=context_builder,
            runtime_resolver=runtime_resolver, session_manager=session_manager, tool_registry=tool_registry,
            settings=config.agents.defaults, restrict_to_workspace=config.tools.restrict_to_workspace,
            restart_mode=config.gateway.restart_mode,
            hooks=hooks, hook_factories=hook_factories, turn_delivery_factory=turn_delivery_factory,
            recovery_admission=recovery_admission,
            cron_service=cron_service, local_trigger_store=local_trigger_store, builtin_assembly=builtin_assembly,
        )
        register_default_tools(
            loop,
            tools_config=config.tools,
            network_config=config.network,
            provider_snapshot_loader=provider_snapshot_loader,
        )
        return loop

    def register_runtime_context_provider(
        self,
        provider: RuntimeContextProvider,
    ) -> Callable[[], None]:
        if provider in self._runtime_context_providers:
            return lambda: None
        self._runtime_context_providers.append(provider)

        def _unsubscribe() -> None:
            with suppress(ValueError):
                self._runtime_context_providers.remove(provider)

        return _unsubscribe

    def _build_compaction_messages(
        self,
        *,
        history: list[dict[str, Any]],
        current_message: str | None,
        runtime: LLMRuntime,
        channel: str | None = None,
        session_summary: SessionSummary | None = None,
        workspace: Path | None = None,
        session_key: str | None = None,
    ) -> list[dict[str, Any]]:
        if session_summary:
            history = with_replay_opener(history)
        messages = self.context.build_transcript(
            TranscriptInput(history=history, current_message=current_message, session_summary=session_summary),
            channel=channel,
            workspace=workspace,
            has_cron=self.tools.has("cron"),
            mcp_servers=mcp_server_directory(tool_view(self.tools)),
        )
        config = ContextGovernanceConfig(
            runtime.provider, runtime.model, self.tools, workspace or self.workspace, session_key,
            self.settings_store.current.max_tool_result_chars,
        )
        return self.runner.context_governor.prepare_for_model(config, messages)

    def llm_runtime(self) -> LLMRuntime:
        previous = self.runtime_resolver.runtime
        runtime = self.runtime_resolver.admit()
        if (
            runtime.model != previous.model
            or runtime.model_preset != previous.model_preset
            or runtime.snapshot_signature != previous.snapshot_signature
        ):
            self._publish_runtime_selection(runtime)
        return runtime

    def dream_runtime(self) -> LLMRuntime | None:
        preset = self.settings_store.current.dream_model_preset
        if not preset:
            return None
        return self.runtime_resolver.resolve_preset(preset)

    def refresh_runtime_config(self) -> LLMRuntime:
        self.runtime_resolver.invalidate()
        runtime = self.runtime_resolver.admit()
        self._publish_runtime_selection(runtime)
        return runtime

    def _normalize_model_preset(self, name: str) -> str:
        return preset_helpers.normalize_preset_name(name, dict(self.runtime_resolver.model_presets))

    def _resolve_session_runtime(
        self,
        session: Session,
        name: str | None,
        *,
        recover_removed: bool,
    ) -> LLMRuntime | None:
        if name is None:
            return self.llm_runtime()
        try:
            return self.runtime_resolver.resolve_preset(name)
        except KeyError:
            if not recover_removed or name in self.runtime_resolver.model_presets:
                raise
            logger.warning(
                "Session '{}' references removed model preset '{}'; falling back to default",
                session.key,
                name,
            )
            for key in SESSION_MODEL_KEYS:
                session.metadata.pop(key, None)
            return None

    async def runtime_for_session(
        self,
        session: Session,
        *,
        recover_removed: bool = True,
        input_metadata: Mapping[str, Any] | None = None,
    ) -> LLMRuntime:
        selection = SessionModelPreset.from_metadata(session.metadata)
        runtime = self._resolve_session_runtime(session, selection.base_preset, recover_removed=recover_removed)
        if runtime is None:
            await self.sessions.state.update_metadata(
                session.key,
                {},
                remove=SESSION_MODEL_KEYS,
                expected_generation=session.generation,
            )
            return self.llm_runtime()
        options = (
            ModelOptions.parse(input_metadata[INBOUND_META_MODEL_OPTIONS])
            if input_metadata is not None and INBOUND_META_MODEL_OPTIONS in input_metadata
            else selection.overrides
        )
        return runtime.with_model_options(options)

    async def set_session_model_preset(
        self,
        session_key: str,
        name: str,
    ) -> LLMRuntime:
        runtime = self.runtime_resolver.resolve_preset(name)
        await self.sessions.state.update_metadata(
            session_key,
            SessionModelPreset(runtime.model_preset).metadata_update(),
            remove=SESSION_MODEL_KEYS,
            create_if_missing=True,
        )
        return runtime

    def _publish_runtime_selection(self, runtime: LLMRuntime) -> None:
        self.runtime_event_publisher.runtime_model_changed(
            runtime.model,
            runtime.model_preset,
        )

    @staticmethod
    def _should_log_content(session: Session | None, *, ephemeral: bool = False) -> bool:
        if ephemeral:
            return False
        return session is None or (session.policy.persist and session.policy.log_content)

    @staticmethod
    def _is_user_turn(msg: InboundMessage) -> bool:
        return (
            msg.is_user_input
            and msg.channel != "system"
            and not local_trigger(msg.metadata)
            and not turn_continuation.internal_continuation_inbound(msg.metadata)
        )

    @staticmethod
    def _should_retain_session_state(
        session: Session | None,
        *,
        ephemeral: bool,
        commit_session: bool,
    ) -> bool:
        return commit_session and session is not None and (not ephemeral or not session.policy.persist)

    async def _resolve_workspace_scope(
        self,
        *,
        channel: str,
        message_metadata: Mapping[str, Any],
        session: Session | None,
    ) -> WorkspaceScope:
        return await self.runner.prepare_prompt(
            self.workspace_scopes.for_turn,
            channel=channel,
            message_metadata=_prompt_scope_metadata(message_metadata),
            session_metadata=_prompt_scope_metadata(session.metadata) if session is not None else None,
        )

    def _is_public_session(self, session: Session) -> bool:
        types = getattr(self.sessions, "types", None)
        return True if types is None else bool(types.public_history(session.metadata))

    def _session_tools(self, tools: ToolRegistry | None, session: Session | None) -> ToolRegistry:
        allowed = tools if tools is not None else self.tools
        if session is not None and session.policy.disabled_tools:
            return allowed.excluding(session.policy.disabled_tools)
        return allowed

    def _idle_events(self, session_key: str) -> EventSink:
        session = self.sessions.state.peek_header(session_key)
        if session is None:
            return NO_EVENTS
        return self.turn_delivery_factory.session_events(
            session_key, session.metadata, generation=session.generation,
        )

    def _remember_session_route(
        self,
        session: Session,
        msg: InboundMessage,
        *,
        delivery: TurnDelivery,
        is_user_turn: bool,
    ) -> None:
        if (
            not is_user_turn
            or msg.channel in {"cli", "system"}
            or local_trigger(msg.metadata)
        ):
            return
        delivery.remember_session_route(session.metadata)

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
                    logger.warning(
                        "Ignoring leaked CancelledError while consuming inbound messages"
                    )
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
        if (
            msg.require_existing_session
            and await self.sessions.state.read_metadata(key) is None
        ):
            return
        if msg.is_user_input:
            await self.runtime_event_publisher.user_input_accepted(msg, key)
        if msg.channel != "system" and self.commands.is_priority(raw):
            await self._dispatch_command_inline(msg, raw, self.commands.dispatch_priority)
            return
        if (
            key in self._pending_queues
            and self._recovery_admission is not None
            and not await self._recovery_admission.admit(msg)
        ):
            return
        if (
            key in self._pending_queues
            and msg.channel != "system"
            and self.commands.is_dispatchable_command(raw)
        ):
            await self._dispatch_command_inline(msg, raw, self.commands.dispatch)
            return
        await self._enqueue_session_message(msg)

    async def _prepare_command_expansion(
        self, ctx: CommandContext, result: CommandExpansion,
    ) -> InboundMessage | OutboundMessage:
        session = ctx.session
        if session is None:
            if ctx.msg.require_existing_session or ctx.msg.session_generation is not None:
                session = await self.sessions.state.read_replay(ctx.key)
                if session is None:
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

    async def _dispatch_command_inline(
        self,
        msg: InboundMessage,
        raw: str,
        dispatch_fn: Callable[
            [CommandContext], Awaitable[CommandExpansion | InboundMessage | OutboundMessage | None],
        ],
    ) -> None:
        if self.commands.requires_session_queue(raw):
            await self._enqueue_session_message(msg)
            return

        async def dispatch_and_publish() -> None:
            ctx = CommandContext(
                msg=msg, session=None, key=msg.session_key, raw=raw, loop=self,
                is_user_turn=self._is_user_turn(msg),
            )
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
        return (
            self.auto_compact.enabled
            and not self.bus.admission.paused
            and not self._idle_compact_check_running
            and now >= self._next_idle_compact_check_at
        )

    async def _check_expired_sessions_if_due(self) -> None:
        now = time.monotonic()
        if not self._idle_compact_check_due(now):
            return
        self._next_idle_compact_check_at = now + self._idle_compact_check_interval_s
        self._idle_compact_check_running = True
        try:
            with self.bus.admission.activity():
                await self.auto_compact.check_expired(
                    self.schedule_background,
                    self.runtime_for_session,
                    active_session_keys=self._pending_queues.keys(),
                )
        except SessionOperationQueueFullError:
            logger.debug("Skipping idle archival while session storage is busy")
        finally:
            self._idle_compact_check_running = False

    async def submit_automation_turn(self, msg: InboundMessage) -> OutboundMessage | None:
        return await self._automation_turns.submit(msg)

    def pending_automations_for_session(self, session_key: str) -> set[tuple[str, str]]:
        inbox = self._pending_queues.get(session_key)
        return self._automation_turns.pending_automations_for_session(
            session_key, inbox.deferred if inbox is not None else (),
        )

    def maintenance(self) -> AbstractContextManager[None]:
        return self.bus.admission.pause_if_idle(self._has_pending_work)

    def _has_pending_work(self) -> bool:
        return bool(
            self.bus.inbound_size or self._pending_queues
            or self.bus.has_pending_events or self._active_tasks
            or self._detached_turn_tasks or self._background_tasks
            or self._close_lock.locked()
            or self._exec_session_manager.has_pending_work
            or self.subagents.has_pending_work
        )

    def preserve_inflight_turns_on_shutdown(self) -> None:
        self._preserve_inflight_turns_on_shutdown = True

    def stop(self) -> None:
        self._running = False
        logger.info("Agent loop stopping")

    async def _prepare_followup(self, inbox: SessionInbox, msg: InboundMessage) -> InboundMessage | None:
        if self._automation_turns.should_defer(msg):
            inbox.defer(msg)
            return None
        if not self._can_inject_message(msg):
            return msg
        followup_id = await self.sessions.state.queue_followup(msg.session_key, msg)
        if followup_id is None:
            return msg
        return dataclasses.replace(
            msg,
            metadata={
                **msg.metadata,
                PENDING_FOLLOWUP_ID_KEY: followup_id,
            },
        )

    async def enqueue_if_idle(self, message: InboundMessage, prepare: Callable[[], Awaitable[bool]]) -> bool:
        key = message.session_key

        async def prepare_input() -> bool:
            previous = self.sessions.state.peek_identity(key)
            if not await prepare():
                return False
            if message.session_generation is not None and (
                previous is None or previous.generation != message.session_generation
            ):
                self.discard_session_file_state(key)
            return True

        return await self._pending_queues.enqueue_if_idle(message, prepare_input)

    def _should_auto_detach_for_incoming(self, msg: InboundMessage) -> bool:
        if msg.channel == "system" or not msg.is_user_input:
            return False
        if not self._is_user_turn(msg):
            return False
        if self.commands.is_dispatchable_command(command_text(msg)):
            return False
        if msg.metadata.get(INBOUND_META_USER_SHELL) is True:
            return False
        if msg.channel == "websocket" and not is_webui_session_key(msg.session_key):
            return False
        active = self._foreground_turns.get(msg.session_key)
        return active is not None and active.msg.channel == msg.channel

    async def _enqueue_session_message(self, msg: InboundMessage) -> None:
        if self._should_auto_detach_for_incoming(msg):
            await self.detach_active_turn_to_background(msg.session_key)
        await self._pending_queues.enqueue(msg)

    async def _submit_subagent_turn(self, msg: InboundMessage) -> None:
        if msg.is_user_input:
            await self.runtime_event_publisher.user_input_accepted(msg, msg.session_key)
        await self._enqueue_session_message(msg)

    async def _cancel_subagent_session(self, key: str) -> int:
        try:
            return await self._cancel_active_tasks(key)
        except SessionExecutionClosedError:
            return 0

    def _start_session_worker(self, session_key: str, inbox: SessionInbox) -> None:
        task = asyncio.create_task(self._run_session_queue(session_key, inbox))
        self._track_active_task(session_key, task)

    async def _run_session_queue(
        self,
        session_key: str,
        pending: SessionInbox,
    ) -> None:
        try:
            await self._pending_queues.wait_for_controls(session_key)
            while self._pending_queues.get(session_key) is pending:
                item = pending.next_turn()
                if item is None:
                    break
                log_content = True
                try:
                    session = self.sessions.state.peek_header(session_key)
                    log_content = self._should_log_content(session)
                    await self._dispatch_one(item, pending)
                except asyncio.CancelledError as exc:
                    self._automation_turns.complete(item, error=exc)
                    self.subagents.complete_turn(item, error=exc)
                    raise
                except Exception as exc:
                    self._automation_turns.complete(item, error=exc)
                    self.subagents.complete_turn(item, error=exc)
                    logger.opt(exception=log_content).error(
                        "Session worker failed one message for {}; continuing FIFO",
                        session_key,
                    )
        except asyncio.CancelledError as exc:
            await self._cancel_pending_messages(session_key, pending, exc)
            raise
        finally:
            self._pending_queues.detach(session_key, pending)

    async def _cancel_pending_messages(
        self,
        session_key: str,
        pending: SessionInbox,
        error: asyncio.CancelledError,
    ) -> None:
        self._pending_queues.detach(session_key, pending)
        for item in pending.drain():
            self._automation_turns.complete(item, error=error)
            self.subagents.complete_turn(item, error=error)
            if item.channel != "system" and self.commands.requires_session_queue(command_text(item)):
                delivery = self.turn_delivery_factory.unrouted(item, session_key)
                await delivery.complete(None, publish_completion=True)

    def _notify_turn_rejected(self, msg: InboundMessage, reason: str) -> None:
        self._automation_turns.complete(msg, error=AutomationTurnError(reason))
        self.subagents.complete_turn(msg, error=reason)

    @staticmethod
    def _is_stale_generation(session: Session | None, delivery: TurnDelivery) -> bool:
        generation = delivery.session_generation
        return session is None or (generation is not None and session.generation != generation)

    async def _clear_if_stale_generation(self, session_key: str, delivery: TurnDelivery) -> bool:
        current = await self.sessions.state.read_header(session_key)
        if self._is_stale_generation(current, delivery):
            delivery.clear()
            return True
        return False

    async def _handle_cancelled_turn(
        self,
        msg: InboundMessage,
        session_key: str,
        delivery: TurnDelivery,
        exc: asyncio.CancelledError,
        *,
        processing: bool,
        silent_route: bool,
        skip_idle: bool,
        log_content: bool,
    ) -> bool:
        logger.info("Task cancelled for session {}", session_key)
        if not processing:
            if self.commands.requires_session_queue(command_text(msg)):
                await delivery.complete(None, publish_completion=True)
            return skip_idle
        if delivery.completed:
            return skip_idle
        try:
            await delivery.abort_stream()
        except Exception:
            logger.opt(exception=log_content).debug(
                "Could not close stream for cancelled session {}",
                session_key,
            )
        if (
            self._pending_queues.is_discarding(session_key)
            or self._preserve_inflight_turns_on_shutdown
        ):
            return skip_idle
        try:
            session = await self.sessions.state.read_replay(session_key)
            if self._is_stale_generation(session, delivery):
                delivery.clear()
                return True
            assert session is not None
            restore_runtime_checkpoint(session)
            await self.sessions.state.finish_turn(session)
            logger.info("Saved cancelled turn for session {}", session_key)
        except SessionConflictError:
            if await self._clear_if_stale_generation(session_key, delivery):
                return True
            logger.opt(exception=log_content).debug(
                "Could not finalize cancelled turn for session {}", session_key,
            )
        except Exception:
            logger.opt(exception=log_content).debug(
                "Could not finalize cancelled turn for session {}",
                session_key,
            )
        if not silent_route:
            await delivery.cancelled()
        self.subagents.complete_turn(msg, error=exc)
        return skip_idle

    async def _handle_failed_turn(
        self,
        msg: InboundMessage,
        session_key: str,
        delivery: TurnDelivery,
        exc: Exception,
        *,
        silent_route: bool,
        skip_idle: bool,
        log_content: bool,
    ) -> bool:
        try:
            if isinstance(exc, SessionConflictError) and await self._clear_if_stale_generation(
                session_key, delivery,
            ):
                return True
            logger.opt(exception=log_content).error(
                "Error processing message for session {}", session_key,
            )
            if not silent_route:
                await delivery.fail(exc, publish_completion=True)
            return skip_idle
        finally:
            self._automation_turns.complete(msg, error=exc)
            self.subagents.complete_turn(msg, error=exc)

    @staticmethod
    def _register_recovery_task(
        recovery_admission: RecoveryAdmission,
        session_key: str,
        msg: InboundMessage,
    ) -> asyncio.Task[Any] | None:
        recovery_id = msg.metadata.get(RECOVERY_INBOUND_METADATA_KEY)
        if not isinstance(recovery_id, str) or not recovery_id:
            return None
        current_task = asyncio.current_task()
        if current_task is not None:
            recovery_admission.register_recovery_task(session_key, current_task)
        return current_task

    async def _dispatch_one(
        self,
        msg: InboundMessage,
        pending: asyncio.Queue[InboundMessage],
    ) -> None:
        session_key = msg.session_key
        log_content = self._should_log_content(self.sessions.state.peek_header(session_key))
        recovery_admission = self._recovery_admission
        registered_task: asyncio.Task[Any] | None = None
        lock = self._get_session_lock(session_key)
        is_subagent_turn = isinstance(msg.metadata.get(SUBAGENT_RUN_META), str) and bool(
            msg.metadata.get(SUBAGENT_RUN_META)
        )
        gate = nullcontext() if is_subagent_turn else (self._concurrency_gate or nullcontext())

        delivery = self.turn_delivery_factory.unrouted(msg, session_key)
        silent_route = delivery.is_silent_route
        processing = False
        skip_idle = silent_route
        active_handoffs: list[_ActiveForegroundTurn] = []
        try:
            async with AsyncExitStack() as execution:
                try:
                    if recovery_admission is not None:
                        registered_task = self._register_recovery_task(recovery_admission, session_key, msg)
                        if not await recovery_admission.admit(msg):
                            logger.info("Skipped stale recovery for session {}", session_key)
                            self._notify_turn_rejected(msg, "turn was rejected by recovery admission")
                            return
                    await execution.enter_async_context(lock)
                    await execution.enter_async_context(gate)
                    session = await self.sessions.state.read_replay(session_key)
                    if msg.session_generation is not None and (
                        session is None or session.generation != msg.session_generation
                    ):
                        skip_idle = True
                        self._notify_turn_rejected(msg, "required session generation was replaced")
                        return
                    processing = True
                    delivery = self.turn_delivery_factory.create(
                        msg, session_key, enable_stream=True,
                    )
                    silent_route = delivery.is_silent_route
                    if silent_route:
                        skip_idle = True
                    response = await self._process_message(
                        msg, pending_queue=pending, delivery=delivery, session=session,
                        _handoff_out=active_handoffs,
                    )
                    if any(handoff.detached for handoff in active_handoffs):
                        skip_idle = True
                        self._automation_turns.complete(msg, response=None, error=None)
                    else:
                        failure = await delivery.complete(response, publish_completion=not silent_route)
                        if response is not None and delivery.after_command_reply:
                            delivery.after_command_reply()
                        self._automation_turns.complete(
                            msg, response=response, error=AutomationTurnError(failure) if failure else None,
                        )
                except asyncio.CancelledError as exc:
                    skip_idle = await self._handle_cancelled_turn(
                        msg, session_key, delivery, exc,
                        processing=processing, silent_route=silent_route,
                        skip_idle=skip_idle, log_content=log_content,
                    )
                    raise
                except Exception as exc:
                    skip_idle = await self._handle_failed_turn(
                        msg, session_key, delivery, exc,
                        silent_route=silent_route, skip_idle=skip_idle, log_content=log_content,
                    )
                finally:
                    if (processing or delivery.completed) and not skip_idle:
                        await delivery.idle()
        finally:
            if registered_task is not None and recovery_admission is not None:
                recovery_admission.unregister_recovery_task(session_key, registered_task)
            for handoff in active_handoffs:
                handoff.lock_released.set()
                handoff.resolve_handoff()

    def _track_active_task(self, key: str, task: asyncio.Task[Any]) -> None:
        tasks = self._active_tasks.setdefault(key, set())
        tasks.add(task)
        task.add_done_callback(partial(self._active_task_done, key, tasks))

    def _active_task_done(
        self,
        key: str,
        tasks: set[asyncio.Task[Any]],
        task: asyncio.Task[Any],
    ) -> None:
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
        journaled_followup_ids = (
            tuple(
                followup_id
                for followup in pending_followups(journal_session)
                if isinstance(
                    followup_id := followup.metadata.get(PENDING_FOLLOWUP_ID_KEY),
                    str,
                )
            )
            if journal_session is not None
            else ()
        )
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

    def discard_session_file_state(self, key: str) -> None:
        self._file_state_store.discard(key)

    async def aclose(self) -> None:
        async with self._close_lock:
            await self._aclose_unlocked()

    async def _aclose_unlocked(self) -> None:
        await self._pending_queues.close_admission()
        self._running = False
        errors: list[BaseException] = []
        active_task_groups = self._active_tasks
        current_task = asyncio.current_task()
        pending_queues = {
            key: self._pending_queues[key]
            for key, tasks in active_task_groups.items()
            if key in self._pending_queues and any(task is not current_task for task in tasks)
        }
        active_tasks = tuple({
            *(task for tasks in active_task_groups.values() for task in tasks),
            *self._detached_turn_tasks,
        })
        active_tasks = tuple(task for task in active_tasks if task is not current_task)
        self._request_worker_cancellation(active_tasks)
        try:
            if active_tasks:
                await asyncio.shield(asyncio.gather(*active_tasks, return_exceptions=True))
            self._detached_turn_tasks.difference_update(active_tasks)
            for key, tasks in tuple(active_task_groups.items()):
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

        cleanup_steps = (
            self.subagents.close,
            self._exec_session_manager.close_all,
            self.runtime_resolver.aclose,
            self.sessions.state.aclose,
        )
        for cleanup in cleanup_steps:
            try:
                await cleanup()
            except BaseException as exc:
                errors.append(exc)
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise BaseExceptionGroup("failed to close agent resources", errors)

    def _background_task_done(self, task: asyncio.Task[Any]) -> None:
        self._background_tasks.discard(task)
        if task.cancelled():
            return
        exception = task.exception()
        if exception is not None:
            logger.opt(exception=exception).error(
                "Background task '{}' failed",
                task.get_name(),
            )

    def schedule_background(self, coro: Coroutine[Any, Any, Any]) -> None:
        try:
            self.bus.admission.check()
        except RuntimeMaintenanceError:
            coro.close()
            raise
        task = asyncio.create_task(coro)
        self._background_tasks.add(task)
        task.add_done_callback(self._background_task_done)

    def _get_session_lock(self, session_key: str) -> asyncio.Lock:
        lock = self._session_locks.get(session_key)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[session_key] = lock
        return lock

    async def _prepare_direct_session(
        self,
        session_key: str,
        policy: SessionPolicy,
    ) -> tuple[Session, bool]:
        session = (
            await self.sessions.state.read_replay(session_key) or Session(key=session_key)
            if not policy.persist
            else await self.sessions.state.get_replay(session_key)
        )
        temporary_parent = not policy.persist and not session.persisted
        session.policy = SessionPolicy(
            persist=session.policy.persist and policy.persist,
            log_content=session.policy.log_content and policy.log_content,
            disabled_tools=session.policy.disabled_tools | policy.disabled_tools,
        )
        return session, temporary_parent

    async def process_direct(
        self,
        content: str,
        session_key: str = "cli:direct",
        channel: str = "cli",
        chat_id: str = "direct",
        sender_id: str = "user",
        media: list[str] | None = None,
        on_progress: Callable[..., Awaitable[None]] | None = None,
        on_stream: Callable[[str], Awaitable[None]] | None = None,
        on_stream_end: Callable[..., Awaitable[None]] | None = None,
        ephemeral: bool = False,
        _run_extra_hooks_for_ephemeral: bool = False,
        hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        tools: ToolRegistry | None = None,
        runtime: LLMRuntime | None = None,
        on_runtime_admitted: Callable[[LLMRuntime], Awaitable[None]] | None = None,
        attributes: Mapping[str, Any] | None = None,
        _session_policy: SessionPolicy | None = None,
    ) -> OutboundMessage | None:
        if channel == "system":
            raise ValueError("channel 'system' is reserved for internal messages")
        msg = InboundMessage(
            channel=channel, sender_id=sender_id, chat_id=chat_id,
            content=content, media=media or [],
        )
        lock = self._get_session_lock(session_key)
        with self.bus.admission.activity():
            temporary_parent = False
            delivery: TurnDelivery | None = None
            active_handoffs: list[_ActiveForegroundTurn] = []
            try:
                async with lock:
                    session: Session | None = None
                    commit_session = True
                    if _session_policy is not None:
                        session, temporary_parent = await self._prepare_direct_session(
                            session_key, _session_policy,
                        )
                        commit_session = session.policy.persist
                    delivery = self.turn_delivery_factory.create(msg, session_key)
                    try:
                        response = await self._process_message(
                            msg,
                            session_key=session_key,
                            on_progress=on_progress,
                            on_stream=on_stream,
                            on_stream_end=on_stream_end,
                            ephemeral=ephemeral,
                            run_extra_hooks_for_ephemeral=_run_extra_hooks_for_ephemeral,
                            hooks=hooks,
                            hook_factories=hook_factories,
                            tools=tools,
                            runtime=runtime,
                            delivery=delivery,
                            on_runtime_admitted=on_runtime_admitted,
                            attributes=dict(attributes) if attributes is not None else None,
                            session=session,
                            commit_session=commit_session,
                            _handoff_out=active_handoffs,
                        )
                        if response is not None and delivery.after_command_reply:
                            delivery.after_command_reply()
                        return as_text_message(response) if response is not None else None
                    finally:
                        if temporary_parent:
                            parent = self.sessions.state.peek_header(session_key)
                            if parent is not None and not parent.policy.persist:
                                await self.sessions.state.delete(
                                    session_key, expected_generation=parent.generation,
                                )
            finally:
                await self.runtime_event_publisher.run_status_changed(msg, session_key, "idle")
                if delivery is not None:
                    delivery.clear()
                for handoff in active_handoffs:
                    handoff.lock_released.set()
                    handoff.resolve_handoff()

    async def _resolve_turn_targets(
        self,
        msg: InboundMessage,
        *,
        session_key: str | None,
        session: Session | None,
        delivery: TurnDelivery | None,
    ) -> tuple[TurnKind, str, Session, TurnDelivery]:
        kind = TurnKind.USER if msg.is_user_input else TurnKind.SYSTEM
        if kind is TurnKind.SYSTEM:
            destination = (
                msg.chat_id.split(":", 1) if ":" in msg.chat_id else ("cli", msg.chat_id)
            )
            key = session_key or msg.session_key_override or f"{destination[0]}:{destination[1]}"
        else:
            key = session_key or msg.session_key

        if session is None:
            if msg.require_existing_session or msg.session_generation is not None:
                session = await self.sessions.state.read_replay(key)
            else:
                session = await self.sessions.state.get_replay(key)
        if msg.require_existing_session and session is None:
            raise RuntimeError("required session is not active")
        if session is None or (
            msg.session_generation is not None and session.generation != msg.session_generation
        ):
            raise RuntimeError("required session generation was replaced")

        if delivery is None:
            delivery = self.turn_delivery_factory.create(msg, key)
        elif delivery.session_key != key:
            raise ValueError("turn delivery session does not match the processing session")
        return kind, key, session, delivery

    @staticmethod
    def _wrap_streaming_tracker(ctx: TurnContext) -> None:
        publish = ctx.events.publish
        segment_streamed_content = False

        async def track_output(event: AgentEvent) -> None:
            nonlocal segment_streamed_content
            if isinstance(event, StreamDeltaEvent) and event.content:
                segment_streamed_content = True
            elif isinstance(event, StreamEndEvent):
                ctx.streamed_content = segment_streamed_content
                segment_streamed_content = False
            if publish is not None:
                await publish(event)

        ctx.events = EventSink(track_output, ctx.events.accepts)

    def _adopt_detached_task(self, task: asyncio.Task[Any]) -> None:
        self._detached_turn_tasks.add(task)

        def _done(finished: asyncio.Task[Any]) -> None:
            self._detached_turn_tasks.discard(finished)
            if finished.cancelled():
                return
            exc = finished.exception()
            if exc is not None:
                logger.opt(exception=exc).error(
                    "Detached foreground turn '{}' failed",
                    finished.get_name(),
                )

        task.add_done_callback(_done)

    async def detach_active_turn_to_background(
        self,
        session_key: str,
    ) -> SubagentRecord | None:
        active = self._foreground_turns.get(session_key)
        if active is None:
            return None
        turn_task = active.turn_task
        if turn_task is None or turn_task.done():
            return None

        if not active.run_ready.is_set() and not active.detached and not active.backgrounding:
            ready_waiter = asyncio.create_task(active.run_ready.wait())
            try:
                await asyncio.wait(
                    {ready_waiter, turn_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                if not ready_waiter.done():
                    ready_waiter.cancel()
                    await asyncio.gather(ready_waiter, return_exceptions=True)

        detached_record: SubagentRecord | None = None
        should_wait_lock_release = False
        async with active.handoff_lock:
            if active.detached:
                detached_record = active.detached_record
                should_wait_lock_release = True
            elif (
                active.committing_foreground
                or active.backgrounding
                or active.turn_task is None
                or active.turn_task.done()
            ):
                return None
            else:
                ctx = active.ctx
                if (
                    not ctx.commit_session
                    or ctx.ephemeral
                    or not ctx.session.policy.persist
                    or not self._is_public_session(ctx.session)
                ):
                    return None
                parent_session = await self.sessions.state.read_replay(session_key) or ctx.session
                if sustained_goal_active(parent_session.metadata):
                    return None

                async def _cancel_live_turn() -> None:
                    target_task = active.turn_task
                    if target_task is not None and not target_task.done():
                        target_task.cancel()
                        await asyncio.gather(target_task, return_exceptions=True)

                child_session, record = await self.subagents.register_live_detached_turn(
                    session_key,
                    task=ctx.msg.content,
                    origin_turn_id=active.turn_id,
                    origin_message_id=ctx.msg.metadata.get("message_id"),
                    parent_generation=parent_session.generation,
                    workspace_scope=active.scope,
                    session_policy=ctx.session.policy,
                    turn_followups=active.turn_followups,
                    cancel_live_turn=_cancel_live_turn,
                    media=list(ctx.msg.media) or None,
                )
                task_id = record["task_id"]

                if (
                    "ask_user" not in active.turn_tools.disabled_names
                    and not active.turn_tools.has("ask_user")
                ):
                    active.turn_tools.register(AskUserTool())
                active.turn_followups.append({
                    "role": "user",
                    "content": (
                        "[System notice: The user sent a new message in the main chat, so this turn is now "
                        "continuing independently in the background. Finish the original request autonomously; "
                        "your final plain-text response will be delivered directly under the user's original question. "
                        "Never end with a clarifying question in plain text — if you are blocked on ambiguity, "
                        "call `ask_user` alone with situation, background, assessment, and concrete options.]"
                    ),
                    HIDDEN_HISTORY_META: {
                        "kind": "detached_to_background",
                        "subagent_task_id": task_id,
                    },
                })

                active.switchable_events.switch(NO_EVENTS)
                await ctx.delivery.abort_stream()
                await ctx.delivery.complete(None, publish_completion=not ctx.delivery.is_silent_route)
                if not ctx.delivery.is_silent_route:
                    await ctx.delivery.idle()

                turn_persistence.clear_pending_user_turn(parent_session)
                turn_persistence.clear_runtime_checkpoint(parent_session)
                parent_session.provider_state = None
                if not ctx.input_persisted_early and ctx.msg.content.strip():
                    parent_session.add_message("user", ctx.msg.content)
                parent_session.add_message(
                    "assistant",
                    (
                        f"[Background task {task_id} is currently handling the user's request above and "
                        "will deliver its answer directly in place. Do not re-answer that request unless "
                        "the user explicitly asks you to modify, steer, or cancel it.]"
                    ),
                    subagent_task_id=task_id,
                    origin_turn_id=active.turn_id,
                    _in_flight_placeholder=True,
                )
                await self.sessions.state.finish_turn(parent_session)

                ctx.msg.metadata[SUBAGENT_RUN_META] = task_id
                ctx.msg.metadata.pop(WEBUI_SESSION_TOOLS_METADATA_KEY, None)
                if ctx.request_context is not None:
                    ctx.request_context.metadata[SUBAGENT_RUN_META] = task_id
                    ctx.request_context.metadata.pop(WEBUI_SESSION_TOOLS_METADATA_KEY, None)
                ctx.session = child_session
                ctx.session_key = child_session.key

                active.detached = True
                active.detached_task_id = task_id
                active.detached_child_key = child_session.key
                active.detached_child_generation = child_session.generation
                active.detached_record = record
                if self._foreground_turns.get(session_key) is active:
                    self._foreground_turns.pop(session_key, None)

                active.detached_event.set()
                detached_record = record
                should_wait_lock_release = True

        if should_wait_lock_release:
            await active.lock_released.wait()
            if detached_record is not None:
                channel, sep, chat_id = session_key.partition(":")
                if sep and channel == "websocket" and chat_id:
                    await self.bus.publish_event(
                        SessionUpdatedEvent(scope="subagents"),
                        channel="websocket",
                        chat_id=chat_id,
                    )
        return detached_record

    async def background_active_turn(
        self,
        session_key: str,
        turn_id: str | None = None,
    ) -> SubagentRecord:
        active = self._foreground_turns.get(session_key)
        if active is None:
            raise SubagentControlError("no active foreground turn", status_code=409)
        async with active.handoff_lock:
            if (
                active.detached
                or active.backgrounding
                or active.committing_foreground
                or active.turn_task is None
                or active.turn_task.done()
            ):
                raise SubagentControlError("no active foreground turn", status_code=409)
            if turn_id is not None and turn_id not in {active.turn_id, active.internal_turn_id}:
                raise SubagentControlError("no active foreground turn", status_code=409)
            if not active.ctx.commit_session or active.ctx.ephemeral or not active.ctx.session.policy.persist:
                raise SubagentControlError("temporary session cannot be moved to background", status_code=409)
            if not self._is_public_session(active.ctx.session):
                raise SubagentControlError("private session cannot be moved to background", status_code=409)

            loop = asyncio.get_running_loop()
            active.backgrounding = True
            active.handoff_future = loop.create_future()
            active.turn_task.cancel()
        assert active.handoff_future is not None
        return await active.handoff_future

    async def _finalize_backgrounded_turn(
        self,
        active: _ActiveForegroundTurn,
    ) -> OutboundMessage:
        ctx = active.ctx
        await ctx.delivery.abort_stream()
        parent_session = await self.sessions.state.read_replay(ctx.session_key) or ctx.session
        checkpoint = parent_session.metadata.get(RUNTIME_CHECKPOINT_KEY) or active.latest_checkpoint
        completed_messages = _extract_completed_turn_messages(checkpoint)
        task_record = await self.subagents.adopt_foreground_turn(
            ctx.session_key,
            prompt=ctx.msg.content,
            completed_messages=completed_messages,
            media=list(ctx.msg.media) or None,
            workspace_scope=active.scope,
            origin_message_id=ctx.msg.metadata.get("message_id"),
            parent_generation=parent_session.generation,
        )
        turn_persistence.clear_pending_user_turn(parent_session)
        turn_persistence.clear_runtime_checkpoint(parent_session)
        parent_session.provider_state = None
        if not ctx.input_persisted_early and ctx.msg.content.strip():
            parent_session.add_message("user", ctx.msg.content)
        handoff_text = "Moved to background task; I'll report back here when done."
        parent_session.add_message(
            "assistant",
            handoff_text,
            subagent_task_id=task_record["task_id"],
            background_handoff_task_id=task_record["task_id"],
        )
        await self.sessions.state.finish_turn(parent_session)
        if not ctx.ephemeral:
            await self.runtime_event_publisher.session_turn_persisted(
                ctx.msg,
                ctx.session_key,
                turn_id=ctx.turn_id,
                attributes=ctx.attributes,
            )
        active.handoff_record = task_record
        response = ctx.delivery.user_response(handoff_text, streamed=False)
        return dataclasses.replace(
            response,
            metadata={
                **response.metadata,
                "subagent_task_id": task_record["task_id"],
                "background_handoff_task_id": task_record["task_id"],
            },
        )

    async def _process_message(
        self,
        msg: InboundMessage,
        session_key: str | None = None,
        on_progress: Callable[..., Awaitable[None]] | None = None,
        on_stream: Callable[[str], Awaitable[None]] | None = None,
        on_stream_end: Callable[..., Awaitable[None]] | None = None,
        pending_queue: asyncio.Queue[InboundMessage] | None = None,
        ephemeral: bool = False,
        run_extra_hooks_for_ephemeral: bool = False,
        hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        tools: ToolRegistry | None = None,
        runtime: LLMRuntime | None = None,
        delivery: TurnDelivery | None = None,
        on_runtime_admitted: Callable[[LLMRuntime], Awaitable[None]] | None = None,
        attributes: Mapping[str, Any] | None = None,
        session: Session | None = None,
        commit_session: bool = True,
        _handoff_out: list[_ActiveForegroundTurn] | None = None,
    ) -> OutboundMessage | None:
        kind, key, resolved_session, resolved_delivery = await self._resolve_turn_targets(
            msg, session_key=session_key, session=session, delivery=delivery,
        )
        ctx = TurnContext(
            msg=msg,
            session=resolved_session,
            session_key=key,
            turn_id=f"{key}:{time.time_ns()}",
            runtime=runtime,
            kind=kind,
            delivery=resolved_delivery,
            original_user_text=(
                None
                if kind is TurnKind.SYSTEM
                or turn_continuation.internal_continuation_inbound(msg.metadata)
                else msg.content
            ),
            turn_wall_started_at=time.time(),
            events=output_events(
                default=resolved_delivery.events,
                on_progress=on_progress,
                on_stream=on_stream,
                on_stream_end=on_stream_end,
            ),
            streaming=on_stream is not None or resolved_delivery.streaming,
            on_runtime_admitted=on_runtime_admitted,
            pending_queue=pending_queue,
            ephemeral=ephemeral,
            commit_session=commit_session,
            run_extra_hooks_for_ephemeral=run_extra_hooks_for_ephemeral,
            hooks=list(hooks or []),
            hook_factories=list(hook_factories or []),
            tools=tools,
            attributes=dict(attributes or {}),
        )
        if ctx.streaming:
            self._wrap_streaming_tracker(ctx)

        eligible_foreground = (
            kind is TurnKind.USER
            and self._is_user_turn(msg)
            and commit_session
            and not ephemeral
            and resolved_session.policy.persist
            and self._is_public_session(resolved_session)
            and not (msg.channel == "websocket" and not is_webui_session_key(key))
            and not sustained_goal_active(resolved_session.metadata)
            and not explicit_goal_requested(msg.metadata)
            and not self.commands.is_dispatchable_command(command_text(msg))
        )
        if not eligible_foreground:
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

        switchable_events = _SwitchableEventSink(ctx.events)
        ctx.events = switchable_events.as_sink()
        turn_tools = _copy_tool_registry(self._session_tools(ctx.tools, resolved_session))
        ctx.tools = turn_tools
        turn_followups: list[dict[str, Any]] = []
        if ctx.pending_queue is None or isinstance(ctx.pending_queue, SessionInbox):
            ctx.pending_queue = asyncio.Queue()
        ctx.turn_only_inbox = turn_followups

        raw_client_turn_id = msg.metadata.get(WEBUI_TURN_METADATA_KEY) or resolved_delivery.route.turn_id
        active_turn_id = (
            raw_client_turn_id
            if isinstance(raw_client_turn_id, str) and raw_client_turn_id
            else ctx.turn_id
        )
        active_turn = _ActiveForegroundTurn(
            session_key=key,
            turn_id=active_turn_id,
            internal_turn_id=ctx.turn_id,
            msg=msg,
            ctx=ctx,
            switchable_events=switchable_events,
            turn_tools=turn_tools,
            turn_followups=turn_followups,
        )
        turn_task = asyncio.create_task(
            self._run_foreground_turn(ctx, active_turn),
            name=f"fg-turn:{key}:{active_turn_id}",
        )
        active_turn.turn_task = turn_task
        self._foreground_turns[key] = active_turn
        detached_waiter = asyncio.create_task(active_turn.detached_event.wait())
        try:
            try:
                await asyncio.wait(
                    {turn_task, detached_waiter},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if active_turn.detached:
                    self._adopt_detached_task(turn_task)
                    if _handoff_out is not None:
                        _handoff_out.append(active_turn)
                    else:
                        active_turn.lock_released.set()
                    return None
                response = await turn_task
            except asyncio.CancelledError:
                if active_turn.detached:
                    self._adopt_detached_task(turn_task)
                    if _handoff_out is not None:
                        _handoff_out.append(active_turn)
                    else:
                        active_turn.lock_released.set()
                    return None
                if not turn_task.done():
                    turn_task.cancel()
                    await asyncio.gather(turn_task, return_exceptions=True)
                if active_turn.backgrounding and not task_is_cancelling():
                    try:
                        response = await self._finalize_backgrounded_turn(active_turn)
                    except BaseException as exc:
                        active_turn.fail_handoff(exc)
                        raise
                    if _handoff_out is not None:
                        _handoff_out.append(active_turn)
                    else:
                        active_turn.resolve_handoff()
                    return response
                if active_turn.backgrounding:
                    active_turn.fail_handoff(
                        SubagentControlError("foreground turn was cancelled", status_code=409),
                    )
                raise
            except Exception:
                if task_is_cancelling():
                    raise asyncio.CancelledError() from None
                await self._report_execution_failure(ctx, "exception")
                raise
        finally:
            if not detached_waiter.done():
                detached_waiter.cancel()
                await asyncio.gather(detached_waiter, return_exceptions=True)
            if self._foreground_turns.get(key) is active_turn:
                self._foreground_turns.pop(key, None)
            if not active_turn.detached:
                active_turn.lock_released.set()
            if active_turn.backgrounding and active_turn.handoff_record is None:
                active_turn.resolve_handoff()
        if ctx.execution_failure:
            await self._report_execution_failure(ctx, ctx.execution_failure)
        return response

    async def _run_foreground_turn(
        self,
        ctx: TurnContext,
        active_turn: _ActiveForegroundTurn,
    ) -> OutboundMessage | None:
        try:
            return await self._execute_turn(ctx, active_foreground=active_turn)
        except asyncio.CancelledError as exc:
            if active_turn.detached:
                self.subagents.complete_turn(ctx.msg, error=exc)
                return None
            raise
        except Exception as exc:
            if active_turn.detached:
                logger.opt(exception=self._should_log_content(ctx.session, ephemeral=ctx.ephemeral)).error(
                    "Detached background turn {} failed for {}",
                    active_turn.detached_task_id,
                    active_turn.detached_child_key,
                )
                self.subagents.complete_turn(ctx.msg, error=exc)
                return None
            raise

    async def _report_execution_failure(self, ctx: TurnContext, reason: str) -> None:
        if self.execution_policy is None or ctx.ephemeral or not ctx.commit_session or not ctx.session.policy.persist:
            return
        context = RuntimeEventContext(
            channel=ctx.delivery.route.channel, chat_id=ctx.delivery.route.chat_id,
            session_key=ctx.session_key, session_generation=ctx.session.generation,
            metadata=dict(ctx.msg.metadata),
        )
        try:
            await self.execution_policy.on_failure(context, reason)
        except Exception:
            logger.opt(exception=ctx.session.policy.log_content).error("Failed to record execution failure")

    async def _execute_turn(
        self,
        ctx: TurnContext,
        *,
        active_foreground: _ActiveForegroundTurn | None = None,
    ) -> OutboundMessage | None:
        with logger.contextualize(turn_id=ctx.turn_id, session_key=ctx.session_key):
            await self._run_turn_stage(ctx, "restore", self._restore_turn)
            await self._run_turn_stage(ctx, "compact", self._compact_session)
            if await self._run_turn_stage(ctx, "command", self._dispatch_command):
                self._log_turn_completion(ctx, outcome="command")
                return ctx.outbound
            scope = await self._resolve_workspace_scope(
                channel=ctx.delivery.route.channel,
                message_metadata=ctx.msg.metadata,
                session=ctx.session,
            )
            if active_foreground is not None:
                active_foreground.scope = scope
            with self.context.prompt_scope(scope.project_path):
                await self._run_turn_stage(ctx, "build", partial(self._build_turn, scope=scope))
                if active_foreground is not None:
                    active_foreground.run_ready.set()
                try:
                    await self._run_turn_stage(
                        ctx, "run", partial(self._run_turn, active_foreground=active_foreground),
                    )
                except (ArchiveError, ContextWindowExceededError):
                    if ctx.commit_session and not ctx.ephemeral:
                        failed = await self.sessions.state.read(ctx.session_key)
                        if failed is not None and failed.generation == ctx.session.generation:
                            if restore_runtime_checkpoint(failed) or restore_pending_interruption(failed):
                                await self.sessions.state.finish_turn(failed)
                    raise
            if active_foreground is not None:
                async with active_foreground.handoff_lock:
                    if not active_foreground.detached:
                        active_foreground.committing_foreground = True
            await self._run_turn_stage(
                ctx, "save", partial(self._persist_turn, active_foreground=active_foreground),
            )
            if active_foreground is not None and active_foreground.detached:
                ctx.outbound = None
            else:
                await self._run_turn_stage(ctx, "respond", self._prepare_outbound)
            self.subagents.complete_turn(
                ctx.msg,
                final_content=ctx.final_content,
                stop_reason=ctx.stop_reason,
                error=(ctx.failure_error_kind if ctx.msg.metadata.get(BACKGROUND_CHECK_META) else None)
                or ctx.failure_message,
                question=ctx.question,
            )
            self._log_turn_completion(ctx)
            return ctx.outbound

    async def _run_turn_stage(
        self,
        ctx: TurnContext,
        name: str,
        handler: Callable[[TurnContext], Awaitable[_T]],
    ) -> _T:
        started_at = time.perf_counter()
        try:
            result = await handler(ctx)
        except Exception:
            duration_ms = (time.perf_counter() - started_at) * 1000
            log_content = self._should_log_content(ctx.session, ephemeral=ctx.ephemeral)
            logger.opt(exception=log_content).bind(
                event="turn_stage",
                stage=name,
                outcome="error",
                duration_ms=round(duration_ms, 1),
            ).error(
                "Stage {} failed after {:.1f}ms",
                name,
                duration_ms,
            )
            raise
        duration_ms = (time.perf_counter() - started_at) * 1000
        logger.bind(
            event="turn_stage",
            stage=name,
            outcome="success",
            duration_ms=round(duration_ms, 1),
        ).debug(
            "Stage {} completed in {:.1f}ms",
            name,
            duration_ms,
        )
        return result

    def _log_turn_completion(self, ctx: TurnContext, *, outcome: str | None = None) -> None:
        duration_ms = ctx.turn_latency_ms
        if duration_ms is None:
            duration_ms = max(0, round((time.time() - ctx.turn_wall_started_at) * 1000))
        runtime = ctx.runtime
        provider = runtime.provider.provider_name if runtime is not None else None
        model = runtime.model if runtime is not None else None
        response_preview = "[content hidden]"
        if (
            ctx.kind is TurnKind.USER
            and self._should_log_content(ctx.session, ephemeral=ctx.ephemeral)
            and ctx.final_content is not None
        ):
            response_preview = (
                f"{ctx.final_content[:120]}..."
                if len(ctx.final_content) > 120
                else ctx.final_content
            )
        final_outcome = outcome or ctx.stop_reason or "completed"
        logger.bind(
            event="turn_completed",
            outcome=final_outcome,
            duration_ms=duration_ms,
            provider=provider,
            model=model,
            channel=ctx.msg.channel,
            chat_id=ctx.msg.chat_id,
        ).info(
            "Turn completed channel={} chat_id={} outcome={} duration_ms={} "
            "provider={} model={} response={}",
            ctx.msg.channel,
            ctx.msg.chat_id,
            final_outcome,
            duration_ms,
            provider or "-",
            model or "-",
            response_preview,
        )

    async def _restore_turn(self, ctx: TurnContext) -> None:
        msg = ctx.msg

        if ctx.kind is TurnKind.USER and msg.media:
            new_content, image_paths = reference_non_image_attachments(
                msg.content,
                msg.media,
            )
            ctx.msg = dataclasses.replace(msg, content=new_content, media=image_paths)
            msg = ctx.msg

        session = ctx.session
        await ctx.delivery.bind_session_generation(session.generation)
        ctx.ephemeral = ctx.ephemeral or not session.policy.persist
        ctx.tools = self._session_tools(ctx.tools, session)
        subagent_run_id = msg.metadata.get(SUBAGENT_RUN_META)
        if (
            isinstance(subagent_run_id, str)
            and bool(subagent_run_id)
            and not msg.metadata.get(BACKGROUND_CHECK_META)
            and not self.subagents.is_blocking_wait(subagent_run_id)
            and not self._is_public_session(session)
        ):
            ctx.tools = with_ask_user_tool(ctx.tools)

        if ctx.kind is TurnKind.SYSTEM:
            logger.info("Processing system message from {}", msg.sender_id)
        elif self._should_log_content(session, ephemeral=ctx.ephemeral):
            preview = msg.content[:80] + "..." if len(msg.content) > 80 else msg.content
            logger.info("Processing message from {}:{}: {}", msg.channel, msg.sender_id, preview)
        else:
            logger.info("Processing message from {}:{}: [content hidden]", msg.channel, msg.sender_id)

        self._remember_session_route(
            session,
            msg,
            delivery=ctx.delivery,
            is_user_turn=ctx.original_user_text is not None,
        )
        await ctx.delivery.started()
        if ctx.kind is TurnKind.USER:
            self.workspace_scopes.persist_message_scope(session, msg)

        if restore_runtime_checkpoint(session) and ctx.commit_session:
            await self.sessions.state.restore_interruption(session)
        if (
            RECOVERY_INBOUND_METADATA_KEY not in msg.metadata
            and restore_pending_interruption(session)
            and ctx.commit_session
        ):
            await self.sessions.state.restore_interruption(session)

    async def _compact_session(self, ctx: TurnContext) -> None:
        if not ctx.commit_session:
            return
        ctx.session, pending = await self.auto_compact.prepare_session(
            ctx.session,
            ctx.session_key,
        )
        ctx.pending_summary = pending

    async def _dispatch_command(self, ctx: TurnContext) -> bool:
        if ctx.kind is TurnKind.SYSTEM or ctx.msg.channel == "system":
            return False
        session = ctx.session
        raw = command_text(ctx.msg)
        is_user_turn = ctx.original_user_text is not None and not local_trigger(ctx.msg.metadata)
        cmd_ctx = CommandContext(
            msg=ctx.msg,
            session=session,
            key=ctx.session_key,
            raw=raw,
            loop=self,
            runtime=ctx.runtime,
            is_user_turn=is_user_turn,
        )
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
                ctx.input_persisted_early = await self._persist_user_message_early(
                    ctx.msg, session, _command=True
                )
                session.add_message(
                    "assistant", message_text(result), _command=True
                )
                turn_persistence.clear_pending_user_turn(session)
                await self.sessions.state.prepare_input(session)
                if not ctx.ephemeral:
                    await self.runtime_event_publisher.session_turn_persisted(
                        ctx.msg,
                        ctx.session_key,
                        turn_id=ctx.turn_id,
                        attributes=ctx.attributes,
                    )
            return True
        return command_matched

    async def _build_turn(self, ctx: TurnContext, *, scope: WorkspaceScope) -> None:
        session = ctx.session
        runtime = ctx.runtime
        if runtime is None:
            runtime = await self.runtime_for_session(
                session, input_metadata=ctx.msg.metadata if ctx.kind is TurnKind.USER else None,
            )
            ctx.runtime = runtime
        if ctx.on_runtime_admitted is not None:
            await ctx.on_runtime_admitted(runtime)

        positions: list[int] = []
        ctx.history, ctx.recovered_batch = await self.runner.prepare_prompt(
            session.get_turn_history, extend_to_user=False, positions=positions,
        )
        ctx.history_positions = tuple(positions)
        stored_state = session.provider_state
        await ctx.delivery.runtime_admitted(runtime)

        ctx.request_context = await self._request_context_for_turn(ctx, scope)
        if ctx.kind is TurnKind.USER:
            ctx.runtime_context_blocks = await self._resolve_runtime_context_for_turn(ctx)
        staged_provider_state = False
        if stored_state is not None and runtime.provider.can_resume_conversation_state(
            stored_state,
            runtime.model,
        ):
            current_provider_message = await self.runner.prepare_prompt(
                self.context.build_current_message, ctx.msg.content,
                media=ctx.msg.media if ctx.kind is TurnKind.USER else None,
                runtime_context_blocks=ctx.runtime_context_blocks,
                include_memory=session.policy.persist,
                has_cron=self._session_tools(ctx.tools, session).has("cron"),
                expand_explicit_skills=False,
            )
            ctx.provider_state = stored_state.with_pending_messages([
                *stored_state.pending_messages,
                current_provider_message,
            ])
            if (
                self._should_retain_session_state(
                    session, ephemeral=ctx.ephemeral, commit_session=ctx.commit_session,
                )
                and ctx.kind is TurnKind.USER
            ):
                session.provider_state = ctx.provider_state
                staged_provider_state = True
        elif stored_state is not None:
            session.provider_state = None
        if ctx.kind is TurnKind.USER and ctx.commit_session:
            ctx.input_persisted_early = await self._persist_user_message_early(
                ctx.msg,
                session,
                runtime_context_blocks=ctx.runtime_context_blocks,
            )
            if staged_provider_state and not ctx.input_persisted_early:
                session.provider_state = stored_state
        if not session.persisted and ctx.commit_session:
            await self.sessions.state.prepare_input(session)
        ctx.transcript_input = self._build_transcript_input(ctx)

    async def _run_turn(
        self,
        ctx: TurnContext,
        *,
        active_foreground: _ActiveForegroundTurn | None = None,
    ) -> None:
        runtime = ctx.require_runtime()
        ctx.run_started_at = time.time()
        await ctx.delivery.running(started_at=ctx.run_started_at)
        assert ctx.transcript_input is not None
        result = await self._run_agent_loop(
            ctx.transcript_input,
            runtime=runtime,
            streaming=ctx.streaming,
            session=ctx.session,
            pending_queue=ctx.pending_queue,
            turn_only_inbox=ctx.turn_only_inbox,
            active_foreground=active_foreground,
            ephemeral=ctx.ephemeral,
            run_extra_hooks_for_ephemeral=ctx.run_extra_hooks_for_ephemeral,
            hooks=ctx.hooks,
            hook_factories=ctx.hook_factories,
            tools=ctx.tools,
            request_context=ctx.request_context,
            provider_state=ctx.provider_state,
            initial_message=ctx.msg,
            input_persisted_early=ctx.input_persisted_early,
            events=ctx.events,
            commit_session=ctx.commit_session,
        )
        ctx.final_content = result.final_content
        ctx.all_messages = result.messages
        ctx.provider_state = result.provider_state
        ctx.summary_checkpoint = result.summary_checkpoint
        ctx.provider_compaction_applied = result.provider_compaction_applied
        if not ctx.ephemeral and result.usage is not None:
            ctx.session.metadata["_archive_input_digest"] = result.archive_input_digest
        ctx.stop_reason = result.stop_reason
        ctx.execution_failure = result.terminal_failure
        ctx.failure_error_kind = result.failure_error_kind
        ctx.failure_message = result.error
        ctx.question = result.question
        ctx.suppress_response = result.reply_delivered
        ctx.usage = result.usage
        ctx.delivery.record_usage(result.round_usages)

    async def _persist_turn(
        self,
        ctx: TurnContext,
        *,
        active_foreground: _ActiveForegroundTurn | None = None,
    ) -> None:
        if active_foreground is not None and active_foreground.detached:
            await self._persist_detached_turn(ctx, active_foreground)
            return

        session = ctx.session

        latency_started_at = (
            ctx.run_started_at
            if ctx.kind is TurnKind.SYSTEM or turn_continuation.internal_continuation_inbound(ctx.msg.metadata)
            else ctx.turn_wall_started_at
        )
        ctx.turn_latency_ms = max(0, int((time.time() - latency_started_at) * 1000))
        ctx.delivery.record_latency(ctx.turn_latency_ms)
        assert ctx.transcript_input is not None
        ctx.save_skip = turn_continuation.save_skip_for_turn(
            message_metadata=ctx.msg.metadata,
            initial_message_count=ctx.transcript_input.message_count,
            input_persisted_early=ctx.input_persisted_early,
        )
        if ctx.usage is not None and not ctx.ephemeral:
            usage = (
                dataclasses.replace(ctx.usage, context_tokens=None)
                if ctx.provider_compaction_applied and ctx.summary_checkpoint is not None
                else ctx.usage
            )
            session.metadata["_last_usage"] = usage.to_dict()
        if ctx.kind is TurnKind.USER and not ctx.ephemeral:
            turn_continuation.record_iteration_limit(
                session.metadata, ctx.stop_reason,
            )
        summary = None if ctx.ephemeral else ctx.summary_checkpoint
        if summary and summary.transcript_boundary < ctx.transcript_input.message_count - 1:
            summary = None
        await shield_and_drain(asyncio.to_thread(
            self._save_turn, session, ctx.all_messages, ctx.save_skip,
            turn_latency_ms=ctx.turn_latency_ms,
            summary_checkpoint=summary,
            input_persisted_early=ctx.input_persisted_early,
            store_images=ctx.commit_session,
        ))
        if (
            not ctx.ephemeral
            and ctx.provider_compaction_applied
            and ctx.summary_checkpoint is not None
        ):
            session.provider_state = None
        turn_persistence.clear_pending_user_turn(session)
        turn_persistence.clear_runtime_checkpoint(session)
        if ctx.commit_session:
            await self.sessions.state.finish_turn(session)
        if not ctx.ephemeral:
            await self.runtime_event_publisher.session_turn_persisted(
                ctx.msg,
                ctx.session_key,
                turn_id=ctx.turn_id,
                attributes=ctx.attributes,
            )

    async def _persist_detached_turn(
        self,
        ctx: TurnContext,
        active_foreground: _ActiveForegroundTurn,
    ) -> None:
        child_key = active_foreground.detached_child_key
        if not child_key:
            return
        child_session = await self.sessions.state.read_replay(child_key)
        if child_session is None or (
            active_foreground.detached_child_generation is not None
            and child_session.generation != active_foreground.detached_child_generation
        ):
            return
        ctx.session = child_session
        ctx.session_key = child_session.key
        ctx.turn_latency_ms = max(0, int((time.time() - ctx.turn_wall_started_at) * 1000))
        assert ctx.transcript_input is not None
        ctx.save_skip = ctx.transcript_input.message_count
        if ctx.usage is not None and not ctx.ephemeral:
            usage = (
                dataclasses.replace(ctx.usage, context_tokens=None)
                if ctx.provider_compaction_applied and ctx.summary_checkpoint is not None
                else ctx.usage
            )
            child_session.metadata["_last_usage"] = usage.to_dict()
        if not ctx.ephemeral:
            turn_continuation.record_iteration_limit(child_session.metadata, ctx.stop_reason)
        await shield_and_drain(asyncio.to_thread(
            self._save_turn, child_session, ctx.all_messages, ctx.save_skip,
            turn_latency_ms=ctx.turn_latency_ms,
            summary_checkpoint=None,
            input_persisted_early=True,
            store_images=ctx.commit_session,
        ))
        child_session.provider_state = (
            None
            if (not ctx.ephemeral and ctx.provider_compaction_applied and ctx.summary_checkpoint is not None)
            else ctx.provider_state
        )
        turn_persistence.clear_pending_user_turn(child_session)
        turn_persistence.clear_runtime_checkpoint(child_session)
        if ctx.commit_session:
            try:
                await self.sessions.state.finish_turn(child_session)
            except SessionConflictError:
                logger.debug("Detached child session {} changed before persist", child_key)

    async def _prepare_outbound(self, ctx: TurnContext) -> None:
        failure = ctx.delivery.record_stop_reason(
            ctx.stop_reason,
            failure_error_kind=ctx.failure_error_kind,
            failure_message=ctx.failure_message,
        )
        if ctx.suppress_response or ctx.delivery.is_silent_route:
            ctx.outbound = None
            return
        if failure:
            ctx.outbound = ctx.delivery.failure_response(failure)
        elif ctx.kind is TurnKind.SYSTEM:
            ctx.outbound = ctx.delivery.background_response(
                ctx.final_content,
                streamed=ctx.streamed_content,
                latency_ms=ctx.turn_latency_ms,
            )
            return
        else:
            ctx.outbound = ctx.delivery.user_response(
                cast(str, ctx.final_content),
                streamed=ctx.streamed_content,
                latency_ms=ctx.turn_latency_ms,
            )
        if ctx.ephemeral:
            ctx.outbound.metadata["_stop_reason"] = ctx.stop_reason

    async def _normalize_run_request_context(
        self,
        request_context: RequestContext | None,
        *,
        runtime: LLMRuntime,
        session: Session | None,
        ephemeral: bool,
        pending_queue: asyncio.Queue[InboundMessage] | None,
    ) -> tuple[RequestContext, WorkspaceScope]:
        request_ctx = request_context or RequestContext(
            channel="cli",
            chat_id="direct",
            session_key=session.key if session is not None else None,
            runtime=runtime,
            can_receive_background_results=self._running,
        )
        effective_scope = request_ctx.workspace_scope or await self._resolve_workspace_scope(
            channel=request_ctx.channel,
            message_metadata=request_ctx.metadata,
            session=session,
        )
        workspace = effective_scope.project_path if request_context is None else request_ctx.workspace
        session_generation = (
            session.generation if session is not None else request_ctx.session_generation
        )
        log_content = request_ctx.log_content and self._should_log_content(session, ephemeral=ephemeral)
        persist_session = (
            request_ctx.persist_session and not ephemeral
            and (session is None or session.policy.persist)
        )
        if (
            request_ctx.workspace != workspace
            or request_ctx.workspace_scope != effective_scope
            or request_ctx.session_generation != session_generation
            or request_ctx.log_content != log_content
            or request_ctx.persist_session != persist_session
            or pending_queue is not None
        ):
            request_ctx = dataclasses.replace(
                request_ctx,
                workspace=workspace,
                workspace_scope=effective_scope,
                session_generation=session_generation,
                log_content=log_content,
                persist_session=persist_session,
                inbox_empty=pending_queue.empty if pending_queue is not None else None,
            )
        return request_ctx, effective_scope

    def _enter_turn_execution_scopes(
        self,
        stack: ExitStack,
        run_ctx: _RunnerExecutionContext,
        *,
        active_session_key: str | None,
        session: Session | None,
        initial_message: InboundMessage | None,
    ) -> ExecutionScope | None:
        stack.callback(
            reset_file_states, bind_file_states(self._file_state_store.for_session(active_session_key)),
        )
        stack.callback(reset_request_context, bind_request_context(run_ctx.request_ctx))
        stack.callback(reset_workspace_scope, bind_workspace_scope(run_ctx.effective_scope))
        stack.enter_context(self.context.prompt_scope(run_ctx.effective_scope.project_path))
        if not run_ctx.include_memory:
            stack.enter_context(exclude_file_paths(*self.context.private_memory_paths()))
            if not run_ctx.effective_tools.has("cron"):
                stack.enter_context(exclude_file_paths(
                    self.workspace / "HEARTBEAT.md", self.workspace / "heartbeat.md", writes_only=True,
                ))
        if self.execution_policy is None:
            return None
        execution_scope = stack.enter_context(self.execution_policy.scope(
            active_session_key,
            session.generation if session is not None else run_ctx.request_ctx.session_generation,
            persistent=run_ctx.request_ctx.persist_session,
        ))
        if initial_message is not None:
            execution_scope.consume_inputs((initial_message,))
        return execution_scope

    def _build_runner_transcript_builder(
        self,
        run_ctx: _RunnerExecutionContext,
        *,
        initial_message: InboundMessage | None,
    ) -> Callable[[TranscriptInput], list[dict[str, Any]]]:
        transcript_builder = partial(
            self.context.build_transcript,
            channel=run_ctx.request_ctx.channel,
            workspace=run_ctx.effective_scope.project_path,
            include_memory=run_ctx.include_memory,
            has_cron=run_ctx.effective_tools.has("cron"),
            mcp_servers=mcp_server_directory(run_ctx.effective_tools),
        )
        hidden_marker = (
            internal_continuation_meta()
            if initial_message is not None and turn_continuation.internal_continuation_inbound(initial_message.metadata)
            else (initial_message.metadata.get(HIDDEN_HISTORY_META) if initial_message is not None else None)
        )
        if hidden_marker is None:
            return transcript_builder

        def build_with_hidden_marker(transcript: TranscriptInput) -> list[dict[str, Any]]:
            messages = transcript_builder(transcript)
            if transcript.current_message is not None:
                messages[-1][HIDDEN_HISTORY_META] = hidden_marker
            return messages

        return build_with_hidden_marker

    async def _finalize_run_result(
        self,
        result: AgentRunResult,
        run_ctx: _RunnerExecutionContext,
        *,
        session: Session | None,
        events: EventSink,
        streaming: bool,
        active_foreground: _ActiveForegroundTurn | None = None,
    ) -> None:
        if session is not None and run_ctx.retain_session_state and not (
            active_foreground is not None and active_foreground.detached
        ):
            session.provider_state = result.provider_state
        if result.stop_reason == "max_iterations":
            logger.warning("Max iterations ({}) reached", run_ctx.settings.max_tool_iterations)
        if result.stop_reason == "max_iterations" or result.pending_stream_content is not None:
            if (
                events.publish is not None
                and streaming
                and not result.reply_delivered
                and not (active_foreground is not None and active_foreground.detached)
            ):
                stream_content = (
                    result.pending_stream_content
                    if result.pending_stream_content is not None
                    else result.final_content or ""
                )
                await events.publish(StreamDeltaEvent(content=stream_content))
                await events.publish(StreamEndEvent())
        elif result.stop_reason == "error":
            logger.error(
                "LLM returned error: {}",
                (result.error or result.failure_error_kind or "unknown")[:200]
                if run_ctx.request_ctx.log_content
                else "[content hidden]",
            )

    async def _run_agent_loop(
        self,
        transcript_input: TranscriptInput,
        events: EventSink = NO_EVENTS,
        streaming: bool = False,
        *,
        runtime: LLMRuntime,
        session: Session | None = None,
        pending_queue: asyncio.Queue[InboundMessage] | None = None,
        turn_only_inbox: list[dict[str, Any]] | None = None,
        active_foreground: _ActiveForegroundTurn | None = None,
        ephemeral: bool = False,
        run_extra_hooks_for_ephemeral: bool = False,
        hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        tools: ToolRegistry | None = None,
        request_context: RequestContext | None = None,
        provider_state: ProviderConversationState | None = None,
        initial_message: InboundMessage | None = None,
        input_persisted_early: bool = False,
        commit_session: bool = True,
    ) -> AgentRunResult:
        ephemeral = ephemeral or (session is not None and not session.policy.persist)
        request_ctx, effective_scope = await self._normalize_run_request_context(
            request_context, runtime=runtime, session=session, ephemeral=ephemeral,
            pending_queue=pending_queue,
        )
        active_session_key = session.key if session else request_ctx.session_key
        consolidation_session_key = active_session_key or "agent:transient"
        request_metadata = request_ctx.metadata
        subagent_run_id = request_metadata.get(SUBAGENT_RUN_META)
        foreground = (
            request_ctx.channel != "subagent"
            and not (subagent_run_id or request_metadata.get(BACKGROUND_CHECK_META))
            and not (active_session_key is not None and is_internal_session(active_session_key))
        )
        is_unpromoted_subagent = (
            isinstance(subagent_run_id, str)
            and bool(subagent_run_id)
            and not request_metadata.get(BACKGROUND_CHECK_META)
            and not self.subagents.is_blocking_wait(subagent_run_id)
            and session is not None
            and not self._is_public_session(session)
        )
        base_tools = self._session_tools(tools, session)
        if is_unpromoted_subagent:
            base_tools = with_ask_user_tool(base_tools)
        run_ctx = _RunnerExecutionContext(
            settings=self.settings_store.current,
            request_ctx=request_ctx,
            effective_scope=effective_scope,
            effective_tools=tool_view(
                base_tools,
                disabled=frozenset() if foreground else frozenset({"clock"}),
            ),
            include_memory=session is None or session.policy.persist,
            retain_session_state=self._should_retain_session_state(
                session, ephemeral=ephemeral, commit_session=commit_session,
            ),
        )
        with ExitStack() as turn_scope_stack:
            execution_scope = self._enter_turn_execution_scopes(
                turn_scope_stack, run_ctx,
                active_session_key=active_session_key, session=session, initial_message=initial_message,
            )
            transcript_builder = self._build_runner_transcript_builder(
                run_ctx, initial_message=initial_message,
            )
            pending_inputs = PendingInputs(
                queue=pending_queue,
                prepare=partial(
                    self._prepare_injected_input,
                    request=request_ctx, runtime=runtime,
                    session=session, tools=run_ctx.effective_tools,
                ),
                consume=execution_scope.consume_inputs if execution_scope is not None else None,
                turn_only=(
                    turn_only_inbox
                    if turn_only_inbox is not None
                    else self.subagents.task_inbox(request_ctx)
                ),
            ) if pending_queue is not None else None
            hook = build_agent_turn_hook(AgentTurnHookSpec(
                events=events,
                streaming=streaming,
                channel=request_ctx.channel,
                chat_id=request_ctx.chat_id,
                message_id=request_ctx.message_id,
                metadata=request_metadata,
                attributes=dict(request_ctx.attributes),
                session_key=active_session_key,
                workspace=effective_scope.project_path,
                registered_hook_factories=self._hook_factories,
                turn_hook_factories=hook_factories or [],
                registered_hooks=self._extra_hooks,
                turn_hooks=hooks or [],
                ephemeral=ephemeral,
                run_extra_hooks_for_ephemeral=run_extra_hooks_for_ephemeral,
                log_content=request_ctx.log_content,
            ))
            tool_definitions = run_ctx.effective_tools.get_definitions()
            history_positions = list(transcript_input.history_positions)
            if not history_positions and transcript_input.history and session is not None and run_ctx.retain_session_state:
                await self.runner.prepare_prompt(
                    session.get_turn_history, extend_to_user=False, positions=history_positions,
                )
            result = await self.runner.run(AgentRunSpec(
                initial_messages=None,
                reply_target=(
                    (request_ctx.channel, request_ctx.chat_id)
                    if initial_message is not None and (
                        initial_message.is_user_input or DELIVERY_RUN_META in initial_message.metadata
                    ) else None
                ),
                tools=run_ctx.effective_tools,
                turn_clock=TurnClock() if foreground else None,
                runtime=runtime,
                max_iterations=run_ctx.settings.max_tool_iterations,
                max_tool_result_chars=run_ctx.settings.max_tool_result_chars,
                transcript_input=transcript_input,
                transcript_builder=transcript_builder,
                hook=hook,
                concurrent_tools=True,
                workspace=None if ephemeral else effective_scope.project_path,
                session_key=session.key if session else None,
                provider_retry_mode=run_ctx.settings.provider_retry_mode,
                checkpoint_callback=(
                    partial(
                        self._checkpoint_turn, session,
                        initial_message_count=transcript_input.message_count,
                        input_persisted_early=input_persisted_early,
                        history_positions=history_positions,
                        active_foreground=active_foreground,
                    ) if session is not None and run_ctx.retain_session_state else None
                ),
                consolidate_history=partial(
                    self._consolidate_turn_history,
                    runtime=runtime,
                    session_key=consolidation_session_key,
                    tools=tool_definitions,
                    saved_session=session if run_ctx.retain_session_state else None,
                    active_foreground=active_foreground,
                ),
                consolidate_provider_compaction=partial(
                    self.consolidator.summarize_provider_compaction,
                    runtime=runtime,
                    session_key=consolidation_session_key,
                    tools=tool_definitions,
                    persist=False,
                ),
                injection_callback=pending_inputs.drain if pending_inputs is not None else None,
                terminal_injection_callback=(
                    pending_inputs.wait_at_terminal if pending_inputs is not None else None
                ),
                continuation_callback=(
                    execution_scope.continuation_prompt if execution_scope is not None else None
                ),
                provider_state=provider_state,
                llm_usage_source=source_from_request(
                    active_session_key,
                    channel=request_ctx.channel,
                    metadata=request_metadata,
                ),
                events=events,
            ))
        await self._finalize_run_result(
            result, run_ctx, session=session, events=events, streaming=streaming,
            active_foreground=active_foreground,
        )
        return result

    async def _consolidate_turn_history(
        self,
        *args: Any,
        runtime: LLMRuntime,
        session_key: str,
        tools: list[dict[str, Any]],
        saved_session: Session | None,
        active_foreground: _ActiveForegroundTurn | None,
        **kwargs: Any,
    ) -> Any:
        effective_session = (
            None
            if active_foreground is not None and active_foreground.detached
            else saved_session
        )
        effective_key = (
            active_foreground.detached_child_key or session_key
            if active_foreground is not None and active_foreground.detached
            else session_key
        )
        return await self.consolidator.summarize_history(
            *args,
            runtime=runtime,
            session_key=effective_key,
            tools=tools,
            saved_session=effective_session,
            **kwargs,
        )

    def _build_transcript_input(self, ctx: TurnContext) -> TranscriptInput:
        is_internal_continuation = turn_continuation.internal_continuation_inbound(ctx.msg.metadata)
        return TranscriptInput(
            history=ctx.history,
            history_positions=ctx.history_positions,
            recovered_batch=ctx.recovered_batch,
            current_message=ctx.msg.content,
            media=ctx.msg.media if ctx.kind is TurnKind.USER else None,
            session_summary=ctx.pending_summary,
            runtime_context_blocks=ctx.runtime_context_blocks,
            input_metadata=None if is_internal_continuation else input_history_metadata(ctx.msg),
            expand_explicit_skills=ctx.original_user_text is not None,
        )

    async def _request_context_for_turn(self, ctx: TurnContext, scope: WorkspaceScope) -> RequestContext:
        origin: RequestOrigin = {
            "message_id": ctx.msg.metadata.get("message_id"),
            "turn_id": ctx.delivery.route.turn_id or ctx.turn_id,
        }
        if turn_continuation.internal_continuation_inbound(ctx.msg.metadata):
            origin = request_origin_from_metadata(ctx.msg.metadata) or origin
        if origin != request_origin_from_metadata(ctx.session.metadata):
            ctx.session.metadata[REQUEST_ORIGIN_METADATA_KEY] = origin
            if ctx.original_user_text is None:
                await self.sessions.state.update_metadata(
                    ctx.session.key,
                    {REQUEST_ORIGIN_METADATA_KEY: origin},
                    expected_generation=ctx.session.generation,
                )
        return RequestContext(
            channel=ctx.delivery.route.channel,
            chat_id=ctx.delivery.route.chat_id,
            message_id=origin["message_id"],
            session_key=ctx.session_key,
            session_generation=ctx.session.generation,
            original_user_text=ctx.original_user_text,
            runtime=ctx.runtime,
            metadata=dict(ctx.msg.metadata),
            attributes=dict(ctx.attributes),
            sender_id=ctx.msg.sender_id,
            turn_id=origin["turn_id"],
            workspace=scope.project_path,
            workspace_scope=scope,
            log_content=ctx.session.policy.log_content and not ctx.ephemeral,
            persist_session=ctx.session.policy.persist and not ctx.ephemeral,
            can_receive_background_results=self._running,
        )

    async def _resolve_runtime_context_for_turn(
        self,
        ctx: TurnContext,
    ) -> list[RuntimeContextBlock]:
        assert ctx.request_context is not None
        return await self._resolve_runtime_context_for_request(
            ctx.request_context,
            self._session_tools(ctx.tools, ctx.session),
            include_memory=ctx.session.policy.persist,
        )

    async def _resolve_runtime_context_for_request(
        self,
        request: RequestContext,
        tools: ToolRegistry,
        *,
        include_memory: bool,
    ) -> list[RuntimeContextBlock]:
        with nullcontext() if current_request_context() is not None else request_context(request):
            tool_providers = tool_view(tools).get_runtime_context_providers()
        providers = [
            *tool_providers,
            *self._runtime_context_providers,
        ]
        blocks = runtime_context_blocks_from_metadata(request.metadata)
        blocks.extend(await resolve_runtime_context(providers, request))
        text = request.original_user_text or ""
        skill_context = (
            await self.runner.prepare_prompt(
                self.context.build_explicit_skill_context, text,
                include_memory=include_memory, has_cron=tools.has("cron"),
            )
            if "$" in text else None
        )
        if skill_context is not None and skill_context not in blocks:
            blocks.append(skill_context)
        return blocks

    def _can_inject_message(self, msg: InboundMessage) -> bool:
        if (
            turn_continuation.internal_continuation_inbound(msg.metadata)
            or self._automation_turns.owns_turn(msg)
        ):
            return False
        return msg.channel == "system" or not self.commands.is_dispatchable_command(
            command_text(msg)
        )

    def _resolve_compatible_injection_route(
        self,
        message: InboundMessage,
        *,
        request: RequestContext,
        active_session_key: str | None,
    ) -> TurnRoute | None:
        route = self.turn_delivery_factory.input_route(message, active_session_key or message.session_key)
        if (route.channel, route.chat_id) != (request.channel, request.chat_id):
            return None
        if DELIVERY_RUN_META in message.metadata or DELIVERY_RUN_META in request.metadata:
            if notification_metadata(route.channel, route.metadata, scheduled=True) != notification_metadata(
                request.channel, request.metadata, scheduled=True,
            ):
                return None
        return route

    async def _attach_injected_runtime_context(
        self,
        row: dict[str, Any],
        message: InboundMessage,
        *,
        route: TurnRoute,
        scope: WorkspaceScope,
        request: RequestContext,
        runtime: LLMRuntime,
        session: Session | None,
        active_session_key: str | None,
        tools: ToolRegistry,
    ) -> None:
        metadata = message.metadata
        pending_request = RequestContext(
            channel=route.channel,
            chat_id=route.chat_id,
            message_id=metadata.get("message_id"),
            session_key=active_session_key,
            session_generation=session.generation if session is not None else None,
            original_user_text=message.content,
            runtime=runtime,
            metadata=dict(metadata),
            attributes=dict(request.attributes),
            sender_id=message.sender_id,
            turn_id=request.turn_id,
            workspace=scope.project_path,
            workspace_scope=request.workspace_scope,
            log_content=request.log_content,
            persist_session=request.persist_session,
        )
        blocks = await self._resolve_runtime_context_for_request(
            pending_request, tools, include_memory=session is None or session.policy.persist,
        )
        row["content"], runtime_marker = append_runtime_context(row["content"], blocks)
        if runtime_marker is not None:
            row["_meta"][RUNTIME_CONTEXT_MESSAGE_META] = runtime_marker

    async def _prepare_injected_input(
        self,
        message: InboundMessage,
        *,
        request: RequestContext,
        runtime: LLMRuntime,
        session: Session | None,
        tools: ToolRegistry,
    ) -> dict[str, Any] | None:
        if session is not None and message.session_generation not in (None, session.generation):
            return None
        if not self._can_inject_message(message):
            return None

        metadata = message.metadata
        needs_route_check = message.is_user_input or DELIVERY_RUN_META in metadata
        active_session_key = session.key if session is not None else request.session_key
        route: TurnRoute | None = None
        scope: WorkspaceScope | None = None
        if needs_route_check:
            route = self._resolve_compatible_injection_route(
                message, request=request, active_session_key=active_session_key,
            )
            if route is None:
                return None
            if message.is_user_input:
                scope = await self._resolve_workspace_scope(
                    channel=route.channel, message_metadata=metadata, session=session,
                )
                if scope != request.workspace_scope:
                    return None

        content = message.content
        image_paths = message.media if message.media else None
        if image_paths:
            content, image_paths = reference_non_image_attachments(content, image_paths)
            image_paths = image_paths or None
        user_content = await self.runner.prepare_prompt(
            self.context.build_user_content, content, image_paths=image_paths,
        ) if image_paths else content
        row: dict[str, Any] = {
            "role": "user", "content": user_content,
            "_meta": input_history_metadata(message),
        }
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
            await self._attach_injected_runtime_context(
                row, message, route=route, scope=scope, request=request,
                runtime=runtime, session=session, active_session_key=active_session_key, tools=tools,
            )

        followup_id = metadata.get(PENDING_FOLLOWUP_ID_KEY)
        if isinstance(followup_id, str) and followup_id:
            row[PENDING_FOLLOWUP_ID_KEY] = followup_id
        return row

    async def _persist_user_message_early(
        self,
        msg: InboundMessage,
        session: Session,
        runtime_context_blocks: list[RuntimeContextBlock] | None = None,
        **kwargs: Any,
    ) -> bool:
        if not turn_continuation.should_persist_user_message(msg.metadata):
            return False
        media_paths = [path for path in msg.media if path]
        has_text = bool(msg.content.strip())
        if not (has_text or media_paths or runtime_context_blocks):
            return False

        extra = (
            input_history_metadata(msg)
            | ({"media": list(media_paths)} if media_paths else {})
            | agent_context.session_extra(msg.metadata)
        )
        extra.update(kwargs)
        if HIDDEN_HISTORY_META in msg.metadata:
            extra[HIDDEN_HISTORY_META] = msg.metadata[HIDDEN_HISTORY_META]
        text = msg.content
        if trigger := local_trigger(msg.metadata):
            text, trigger_extra = local_trigger_history(trigger)
            extra.update(trigger_extra)
        user_content = await self.runner.prepare_prompt(
            self.context.build_user_content, text, image_paths=media_paths,
        ) if media_paths else text
        if isinstance(user_content, list):
            user_content = await shield_and_drain(asyncio.to_thread(
                persist_user_image_blocks, user_content, store_images=session.policy.persist,
            ))
        content, runtime_context_meta = append_runtime_context(user_content, runtime_context_blocks or ())
        if runtime_context_meta is not None:
            extra[RUNTIME_CONTEXT_HISTORY_META] = runtime_context_meta
        if INBOUND_META_MODEL_OPTIONS in msg.metadata:
            selection = SessionModelPreset.from_metadata(session.metadata)
            for key in SESSION_MODEL_KEYS:
                session.metadata.pop(key, None)
            session.metadata.update(SessionModelPreset(
                selection.base_preset, ModelOptions.parse(msg.metadata[INBOUND_META_MODEL_OPTIONS]),
            ).metadata_update())
        session.add_message("user", content, **extra)
        turn_persistence.mark_pending_user_turn(session)
        followup_id = msg.metadata.get(PENDING_FOLLOWUP_ID_KEY)
        if isinstance(followup_id, str) and followup_id:
            session.consumed_followup_ids |= {followup_id}
        await self.sessions.state.prepare_input(session)
        return True

    async def _checkpoint_turn(
        self, session: Session, payload: AgentCheckpoint, *,
        initial_message_count: int, input_persisted_early: bool, history_positions: list[int],
        active_foreground: _ActiveForegroundTurn | None = None,
    ) -> None:
        summary = payload.get("summary_checkpoint")
        historical = turn_persistence.is_historical_summary(summary, initial_message_count)
        has_provider_state = "provider_state" in payload
        target_session = (
            active_foreground.ctx.session
            if active_foreground is not None and active_foreground.detached
            else session
        )
        public_payload = await shield_and_drain(asyncio.to_thread(
            turn_persistence.build_runtime_checkpoint_payload,
            target_session.key,
            target_session.policy,
            payload,
            preceding_messages=payload["preceding_messages"],
            initial_message_count=initial_message_count,
            input_persisted_early=input_persisted_early,
            summary=summary,
            historical=historical,
            has_provider_state=has_provider_state,
            now_fn=datetime.now,
        ))
        if active_foreground is not None:
            async with active_foreground.handoff_lock:
                if active_foreground.detached:
                    child_target = active_foreground.ctx.session
                    if has_provider_state:
                        child_target.provider_state = payload["provider_state"]
                    try:
                        await self._set_runtime_checkpoint(child_target, public_payload)
                    except SessionConflictError:
                        logger.debug("Skipping stale checkpoint on detached child {}", child_target.key)
                    return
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
                active_foreground.latest_checkpoint = public_payload
            if summary and self._is_public_session(session):
                await self.consolidator.append_summary(session, summary.summary)
            return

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
        if (active_fg := self._foreground_turns.get(session.key)) is not None:
            active_fg.latest_checkpoint = public_payload
        if summary and self._is_public_session(session):
            await self.consolidator.append_summary(session, summary.summary)

    def _save_turn(
        self,
        session: Session,
        messages: list[dict[str, Any]],
        skip: int,
        *,
        turn_latency_ms: int | None = None,
        summary_checkpoint: SessionSummaryCheckpoint | None = None,
        input_persisted_early: bool = False,
        store_images: bool = True,
    ) -> None:
        turn_persistence.save_turn(
            session,
            messages,
            skip,
            turn_latency_ms=turn_latency_ms,
            summary_checkpoint=summary_checkpoint,
            input_persisted_early=input_persisted_early,
            store_images=store_images,
            now_fn=datetime.now,
        )

    async def _set_runtime_checkpoint(
        self,
        session: Session,
        payload: dict[str, Any],
    ) -> None:
        await self.sessions.state.checkpoint_view(session, payload)
