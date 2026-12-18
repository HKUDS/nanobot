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
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Literal, TypeVar, cast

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
from nanobot.agent.tools.runtime_control import AgentRuntimeControl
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
    DirectActorProvenance,
    InboundMessage,
    OutboundMessage,
)
from nanobot.bus.outbound_events import (
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.notification_routes import notification_metadata
from nanobot.command import CommandContext, CommandRouter
from nanobot.command.builtin import register_core_commands
from nanobot.command.results import as_text_message, message_text
from nanobot.command.router import CommandExpansion, command_text
from nanobot.config.live_settings import SettingsStore
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import AgentDefaults, ModelPresetConfig
from nanobot.events import NO_EVENTS, AgentEvent, EventSink
from nanobot.execution.files import exclude_file_paths
from nanobot.llm_usage.context import source_from_request
from nanobot.providers.base import LLMProvider, LLMUsage, ProviderConversationState
from nanobot.providers.factory import ProviderSnapshot
from nanobot.providers.model_options import ModelOptions
from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RUNTIME_CONTEXT_MESSAGE_META,
    PersistedTurnObserver,
    PersistedTurnRecord,
    PublicTurnMessage,
    RuntimeContextBlock,
    RuntimeContextProvider,
    append_runtime_context,
    public_history_message,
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
from nanobot.session import turn_continuation
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, is_hidden_history_message
from nanobot.session.image_attachments import persist_user_image_blocks
from nanobot.session.manager import SESSION_CACHE_MAX_SIZE, Session, SessionManager, SessionPolicy
from nanobot.session.message_metadata import input_history_metadata, persisted_message
from nanobot.session.model_selection import (
    SESSION_MODEL_KEYS,
    SessionModelPreset,
)
from nanobot.session.recovery import (
    PENDING_FOLLOWUP_ID_KEY,
    PENDING_USER_TURN_KEY,
    PROVIDER_STATE_CHECKPOINT_VERSION,
    PROVIDER_STATE_CHECKPOINT_VERSION_KEY,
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
from nanobot.utils.helpers import image_placeholder_text
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.progress_events import output_events

if TYPE_CHECKING:
    from nanobot.agent.tools.web_config import WebToolsConfig
    from nanobot.config.schema import (
        Config,
        ToolsConfig,
    )
    from nanobot.cron.service import CronService
    from nanobot.triggers.local_store import LocalTriggerStore

_T = TypeVar("_T")


def _prompt_scope_metadata(metadata: Mapping[str, Any]) -> dict[str, Any]:
    key = WORKSPACE_SCOPE_METADATA_KEY
    return {key: deepcopy(metadata[key])} if key in metadata else {}


def _public_turn_message_text(content: object) -> str:
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for raw_block in cast(list[object], content):
        if not isinstance(raw_block, dict):
            continue
        block = cast(dict[str, object], raw_block)
        meta = block.get("_meta")
        if isinstance(meta, dict) and cast(dict[str, object], meta).get("image_source"):
            continue
        text = block.get("text")
        if block.get("type") == "text" and isinstance(text, str) and text.strip():
            parts.append(text.strip())
    return "\n".join(parts).strip()


def _extract_public_turn_messages(
    session: Session,
    start_index: int,
) -> tuple[PublicTurnMessage, ...]:
    local_start = max(0, start_index - session.message_offset)
    items: list[PublicTurnMessage] = []
    for index, raw in enumerate(
        session.messages[local_start:],
        start=session.message_offset + local_start,
    ):
        role = raw.get("role")
        if (
            role not in {"user", "assistant"}
            or raw.get("_command")
            or is_hidden_history_message(raw)
            or raw.get("_recovery_interrupted")
            or raw.get("_channel_delivery")
        ):
            continue
        public = public_history_message(raw)
        text = _public_turn_message_text(public.get("content"))
        if not text:
            continue
        raw_timestamp = public.get("timestamp")
        raw_input_id = public.get("input_id")
        items.append({
            "message_index": index,
            "role": cast("Literal['user', 'assistant']", role),
            "content": text,
            "timestamp": raw_timestamp if isinstance(raw_timestamp, str) else None,
            "input_id": raw_input_id if isinstance(raw_input_id, str) and raw_input_id else None,
        })
    return tuple(items)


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
    failure_error_kind: str | None = None
    failure_message: str | None = None
    streamed_content: bool = False

    input_persisted_early: bool = False
    turn_message_start: int = 0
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
    # SDK temporary turns use an isolated draft; gateway temporary chats retain owner state.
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
        """Return the runtime established by the BUILD stage."""
        if self.runtime is None:
            raise RuntimeError("turn runtime is not initialized; BUILD must run before this stage")
        return self.runtime


@dataclass(slots=True)
class _ActiveTurnState:
    """Mutable turn-local request snapshot tracking sticky mixed-origin merges."""

    request: RequestContext
    mixed_origin: bool = False


class AgentLoop:
    """
    The agent loop is the core processing engine.

    It:
    1. Receives messages from the bus
    2. Builds context with history, memory, skills
    3. Calls the LLM
    4. Executes tool calls
    5. Sends responses back
    """

    @property
    def tool_names(self) -> list[str]:
        return self.tools.tool_names

    @property
    def provider(self) -> LLMProvider:
        """Provider selected for future turn admissions."""
        return self.runtime_resolver.runtime.provider

    @property
    def model(self) -> str:
        """Model selected for future turn admissions."""
        return self.runtime_resolver.runtime.model

    @property
    def context_window_tokens(self) -> int:
        """Context limit selected for future turn admissions."""
        return self.runtime_resolver.runtime.context_window_tokens

    @property
    def model_presets(self) -> Mapping[str, ModelPresetConfig]:
        """Configured model presets exposed for selection and display."""
        return self.runtime_resolver.model_presets

    @property
    def model_preset(self) -> str | None:
        return self.runtime_resolver.model_preset

    @model_preset.setter
    def model_preset(self, name: str | None) -> None:
        self.set_model_preset(name)

    def llm_runtime(self) -> LLMRuntime:
        """Resolve the immutable default used to admit the next turn."""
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
        """Resolve the optional preset used for Dream without changing defaults."""
        preset = self.settings_store.current.dream_model_preset
        if not preset:
            return None
        return self.runtime_resolver.resolve_preset(preset)

    def __init__(
        self, *, bus: MessageBus, context_builder: ContextBuilder, runtime_resolver: ModelRuntimeResolver,
        session_manager: SessionManager, tool_registry: ToolRegistry,
        settings: AgentDefaults, tools_config: ToolsConfig, network_config: NetworkConfig,
        cron_service: CronService | None = None,
        hooks: list[AgentHook] | None = None,
        hook_factories: list[AgentTurnHookFactory] | None = None,
        turn_delivery_factory: TurnDeliveryFactory | None = None,
        runtime_model_publisher: Callable[[str, str | None], None] | None = None,
        restart_mode: str = "auto",
        local_trigger_store: LocalTriggerStore | None = None,
        recovery_admission: RecoveryAdmission | None = None,
        builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter], ExecutionPolicy] | None = None,
        provider_snapshot_loader: Callable[..., ProviderSnapshot] | None = None,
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
        self._runtime_model_publisher = runtime_model_publisher
        self.context = context_builder
        self.workspace = context_builder.workspace
        self.runtime_resolver = runtime_resolver
        self.tools_config = tools_config
        self.network_config = network_config
        self.exec_config = tools_config.exec
        self.cron_service = cron_service
        self.local_trigger_store = local_trigger_store
        self.restrict_to_workspace = tools_config.restrict_to_workspace
        self.workspace_scopes = WorkspaceScopeResolver(
            default_workspace=self.workspace, default_restrict_to_workspace=self.restrict_to_workspace,
        )
        self._start_time = time.time()
        self._extra_hooks: list[AgentHook] = hooks or []
        self._hook_factories: list[AgentTurnHookFactory] = hook_factories or []

        self.sessions = session_manager
        # One file-read/write tracker per logical session. The tool registry is
        # shared by this loop, so tools resolve the active state via contextvars.
        self._file_state_store = FileStateStore(max_sessions=SESSION_CACHE_MAX_SIZE)
        # SessionManager owns every durable deletion entrypoint, including the
        # WebUI and fork rollback paths.  Observe that boundary once instead of
        # duplicating cleanup in each consumer.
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
        self._persisted_turn_observers: list[PersistedTurnObserver] = []
        self._active_tasks: dict[str, set[asyncio.Task[Any]]] = {}
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._close_lock = asyncio.Lock()
        self._session_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
            weakref.WeakValueDictionary()
        )
        # A queue is installed before its single session worker is scheduled.
        # It remains the only admission path until that worker atomically
        # observes the queue empty and removes it.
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
            max_concurrent_subagents=settings.max_concurrent_subagents,
        )
        # NANOBOT_MAX_CONCURRENT_REQUESTS: unset or <=0 means unlimited.
        _max = int(os.environ.get("NANOBOT_MAX_CONCURRENT_REQUESTS", "0"))
        self._concurrency_gate: asyncio.Semaphore | None = (
            asyncio.Semaphore(_max) if _max > 0 else None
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
        self._register_default_tools(provider_snapshot_loader=provider_snapshot_loader)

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
        runtime_model_publisher: Callable[[str, str | None], None] | None = None,
        recovery_admission: RecoveryAdmission | None = None,
        builtin_assembly: Callable[[SessionManager, MessageBus, ToolRegistry, CommandRouter], ExecutionPolicy] | None = None,
    ) -> AgentLoop:
        """Assemble a configured loop using the host's prompt builder and shared tools."""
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
        return cls(
            bus=bus if bus is not None else MessageBus(), context_builder=context_builder,
            runtime_resolver=runtime_resolver, session_manager=session_manager, tool_registry=tool_registry,
            settings=config.agents.defaults, tools_config=config.tools, network_config=config.network,
            restart_mode=config.gateway.restart_mode,
            hooks=hooks, hook_factories=hook_factories, turn_delivery_factory=turn_delivery_factory,
            runtime_model_publisher=runtime_model_publisher, recovery_admission=recovery_admission,
            cron_service=cron_service, local_trigger_store=local_trigger_store, builtin_assembly=builtin_assembly,
            provider_snapshot_loader=provider_snapshot_loader,
        )

    @property
    def web_config(self) -> WebToolsConfig:
        return self.tools_config.web

    def invalidate_runtime_config(self) -> None:
        """Invalidate runtime config for lazy refresh at the next admission."""
        self.runtime_resolver.invalidate()

    def refresh_runtime_config(self) -> LLMRuntime:
        """Refresh runtime config now and publish the canonical selection."""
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
        """Capture this input's choices independently of later session updates."""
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
        """Validate and persist one session's preset selection without blocking."""
        runtime = self.runtime_resolver.resolve_preset(name)
        await self.sessions.state.update_metadata(
            session_key,
            SessionModelPreset(runtime.model_preset).metadata_update(),
            remove=SESSION_MODEL_KEYS,
            create_if_missing=True,
        )
        return runtime

    def _publish_runtime_selection(
        self,
        runtime: LLMRuntime,
        *,
        publish_update: bool = True,
    ) -> None:
        if not publish_update:
            return
        if self._runtime_model_publisher is not None:
            self._runtime_model_publisher(runtime.model, runtime.model_preset)
        self.runtime_event_publisher.runtime_model_changed(
            runtime.model,
            runtime.model_preset,
        )

    def set_model_preset(
        self,
        name: str | None,
        *,
        publish_update: bool = True,
    ) -> LLMRuntime:
        """Select a named default runtime for future turns."""
        old_model = self.model
        runtime = self.runtime_resolver.select_preset(name)
        self._publish_runtime_selection(runtime, publish_update=publish_update)
        logger.info(
            "Runtime model switched for next turn: {} -> {}",
            old_model,
            runtime.model,
        )
        return runtime

    def _register_default_tools(
        self,
        *,
        provider_snapshot_loader: Callable[..., ProviderSnapshot] | None,
    ) -> None:
        from nanobot.agent.tools.context import ToolContext
        from nanobot.agent.tools.loader import ToolLoader
        from nanobot.agent.tools.session_messages import session_message_runtime_context

        self.register_runtime_context_provider(session_message_runtime_context)
        runtime_control = AgentRuntimeControl(self)
        self.register_runtime_context_provider(runtime_control.workspace_context)
        self.register_runtime_context_provider(
            partial(turn_continuation.iteration_limit_context, self.sessions.state),
        )
        ctx = ToolContext(
            config=self.tools_config,
            network=self.network_config,
            workspace=str(self.workspace),
            bus=self.bus,
            cron_service=self.cron_service,
            local_trigger_store=self.local_trigger_store,
            exec_session_manager=self._exec_session_manager,
            sessions=self.sessions,
            provider_snapshot_loader=provider_snapshot_loader,
            timezone=self.context.timezone or "UTC",
            workspace_sandbox=self.workspace_scopes.sandbox_status,
            runtime_control=runtime_control,
            subagent_service=self.subagents,
        )
        loader = ToolLoader()
        registered = loader.load(ctx, self.tools)

        logger.info("Registered {} tools: {}", len(registered), registered)

    def _build_compaction_messages(
        self,
        *,
        history: list[dict[str, Any]],
        current_message: str | None,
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
            self.provider, self.model, self.tools, workspace or self.workspace, session_key,
            self.settings_store.current.max_tool_result_chars,
        )
        return self.runner.context_governor.prepare_for_model(config, messages)

    def register_runtime_context_provider(
        self,
        provider: RuntimeContextProvider,
    ) -> Callable[[], None]:
        """Register a per-turn context provider and return an unsubscribe callback."""
        if provider in self._runtime_context_providers:
            return lambda: None
        self._runtime_context_providers.append(provider)

        def _unsubscribe() -> None:
            with suppress(ValueError):
                self._runtime_context_providers.remove(provider)

        return _unsubscribe

    def register_persisted_turn_observer(
        self,
        observer: PersistedTurnObserver,
    ) -> Callable[[], None]:
        """Register a post-commit turn observer and return an unsubscribe callback."""
        if observer in self._persisted_turn_observers:
            return lambda: None
        self._persisted_turn_observers.append(observer)

        def _unsubscribe() -> None:
            with suppress(ValueError):
                self._persisted_turn_observers.remove(observer)

        return _unsubscribe

    async def submit_automation_turn(self, msg: InboundMessage) -> OutboundMessage | None:
        return await self._automation_turns.submit(msg)

    def pending_automations_for_session(self, session_key: str) -> set[tuple[str, str]]:
        inbox = self._pending_queues.get(session_key)
        return self._automation_turns.pending_automations_for_session(
            session_key, inbox.deferred if inbox is not None else (),
        )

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
        if has_text or media_paths or runtime_context_blocks:
            extra = input_history_metadata(msg) | ({"media": list(media_paths)} if media_paths else {}) | agent_context.session_extra(msg.metadata)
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
                # Save choices with their input, in the same order as preset commands.
                selection = SessionModelPreset.from_metadata(session.metadata)
                for key in SESSION_MODEL_KEYS:
                    session.metadata.pop(key, None)
                session.metadata.update(SessionModelPreset(
                    selection.base_preset, ModelOptions.parse(msg.metadata[INBOUND_META_MODEL_OPTIONS]),
                ).metadata_update())
            session.add_message("user", content, **extra)
            self._mark_pending_user_turn(session)
            followup_id = msg.metadata.get(PENDING_FOLLOWUP_ID_KEY)
            if isinstance(followup_id, str) and followup_id:
                session.consumed_followup_ids |= {followup_id}
            await self.sessions.state.prepare_input(session)
            return True
        return False

    def _is_public_session(self, session: Session | None) -> bool:
        if session is None:
            return True
        types = getattr(self.sessions, "types", None)
        return True if types is None else bool(types.public_history(session.metadata))

    def _session_tools(self, tools: ToolRegistry | None, session: Session | None) -> ToolRegistry:
        allowed = tools if tools is not None else self.tools
        if session is not None and session.policy.disabled_tools:
            return allowed.excluding(session.policy.disabled_tools)
        return allowed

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

    @staticmethod
    def _initial_turn_attribution(
        ctx: TurnContext,
    ) -> tuple[str | None, DirectActorProvenance | None]:
        sender_id = ctx.msg.sender_id or None
        if (
            ctx.kind is not TurnKind.USER
            or not ctx.msg.is_user_input
            or turn_continuation.internal_continuation_inbound(ctx.msg.metadata)
        ):
            return sender_id, None
        direct_actor = ctx.msg.direct_actor
        if (
            direct_actor is None
            or ctx.ephemeral
            or not ctx.session.policy.persist
            or ctx.recovered_batch is not None
            or direct_actor.transport != ctx.msg.channel
            or direct_actor.transport != ctx.delivery.route.channel
        ):
            return sender_id, None
        return sender_id, direct_actor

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
                # No new user row will persist this turn's owner before execution.
                await self.sessions.state.update_metadata(
                    ctx.session.key,
                    {REQUEST_ORIGIN_METADATA_KEY: origin},
                    expected_generation=ctx.session.generation,
                )
        sender_id, direct_actor = self._initial_turn_attribution(ctx)
        return RequestContext(
            channel=ctx.delivery.route.channel,
            chat_id=ctx.delivery.route.chat_id,
            inbound_channel=ctx.msg.channel,
            message_id=origin["message_id"],
            session_key=ctx.session_key,
            session_generation=ctx.session.generation,
            original_user_text=ctx.original_user_text,
            runtime=ctx.runtime,
            metadata=dict(ctx.msg.metadata),
            attributes=dict(ctx.attributes),
            sender_id=sender_id,
            turn_id=origin["turn_id"],
            workspace=scope.project_path,
            workspace_scope=scope,
            log_content=ctx.session.policy.log_content and not ctx.ephemeral,
            persist_session=ctx.session.policy.persist and not ctx.ephemeral,
            can_receive_background_results=self._running,
            direct_actor=direct_actor,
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
                is_user_turn=(
                    msg.is_user_input and msg.channel != "system"
                    and not local_trigger(msg.metadata)
                    and not turn_continuation.internal_continuation_inbound(msg.metadata)
                ),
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

        # A shell command may run for up to the configured exec timeout. Keep
        # the inbound consumer responsive when it runs beside an active turn.
        if msg.metadata.get(INBOUND_META_USER_SHELL) is True:
            self.schedule_background(dispatch_and_publish())
            return
        await dispatch_and_publish()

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
        # A cancelling worker still owns its cleanup. Another controller should
        # join it instead of interrupting that cleanup with a second cancel().
        return sum(1 for task in tasks if not task.done() and not task.cancelling() and task.cancel())

    async def _cancel_active_tasks(self, key: str) -> int:
        async with self._pending_queues.controlling(key):
            return await self._cancel_session_work(key)

    async def _cancel_session_work(self, key: str) -> int:
        pending = self._pending_queues.get(key)
        current = asyncio.current_task()
        tracked = self._active_tasks.get(key, set())
        # A command running on the session worker must keep its task and inbox
        # registered until the worker finishes; only other tasks can be stopped.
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
            # A task cancelled before its first step never enters the worker's
            # cleanup handler. Only reclaim that worker's original inbox.
            await self._cancel_pending_messages(key, pending, asyncio.CancelledError())
        if journaled_followup_ids and journal_session is not None:
            # Explicit session cancellation owns the follow-ups accepted before
            # it began. Gateway shutdown uses aclose() directly and keeps this
            # journal intact for startup recovery.
            await self.sessions.state.acknowledge_followups(key, journaled_followup_ids)
        exec_cancelled = await self._exec_session_manager.terminate_by_owner(key)
        sub_cancelled = await self.subagents.cancel_by_parent(key)
        return cancelled + exec_cancelled + sub_cancelled

    async def discard_session(self, key: str) -> None:
        """Stop active work for *key* and forget its cached session."""
        with self.bus.admission.activity():
            async with self._pending_queues.controlling(key, discard=True):
                try:
                    await self.sessions.state.discard(key)
                    await self._cancel_session_work(key)
                finally:
                    self.discard_session_file_state(key)

    def discard_session_file_state(self, key: str) -> None:
        """Forget ephemeral file-read state for a reset or removed session."""
        self._file_state_store.discard(key)

    def _can_inject_message(self, msg: InboundMessage) -> bool:
        if (
            turn_continuation.internal_continuation_inbound(msg.metadata)
            or self._automation_turns.owns_turn(msg)
            or self._automation_turns.should_defer(msg)
        ):
            return False
        return msg.channel == "system" or not self.commands.is_dispatchable_command(
            command_text(msg)
        )

    def _idle_events(
        self,
        session_key: str,
    ) -> EventSink:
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

    async def _prepare_injected_input(
        self,
        message: InboundMessage,
        *,
        turn_state: _ActiveTurnState,
        update_request: Callable[[RequestContext, bool], None],
        runtime: LLMRuntime,
        session: Session | None,
        tools: ToolRegistry,
    ) -> dict[str, Any] | None:
        # Leave stale work to the generation check in independent dispatch, never inject it.
        if session is not None and message.session_generation not in (None, session.generation):
            return None
        if not self._can_inject_message(message):
            return None
        request = turn_state.request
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
        if HIDDEN_HISTORY_META in message.metadata:
            row[HIDDEN_HISTORY_META] = message.metadata[HIDDEN_HISTORY_META]
        metadata = message.metadata
        if message.is_user_input or DELIVERY_RUN_META in metadata:
            active_session_key = session.key if session is not None else request.session_key
            route = self.turn_delivery_factory.input_route(message, active_session_key or message.session_key)
            # Merged replies use the first input's destination. Keep a scheduled
            # finding for another chat or thread queued for independent dispatch.
            if (route.channel, route.chat_id) != (request.channel, request.chat_id):
                return None
            if DELIVERY_RUN_META in metadata or DELIVERY_RUN_META in request.metadata:
                if notification_metadata(route.channel, route.metadata, scheduled=True) != notification_metadata(
                    request.channel, request.metadata, scheduled=True,
                ):
                    return None
            if not message.is_user_input:
                # A finding may join an ordinary turn. Restrict scheduling for the
                # remainder of this request without inheriting its delivery ID.
                if is_scheduled_result(metadata):
                    request.metadata[CRON_REPORT_META] = True
                update_request(
                    dataclasses.replace(
                        request,
                        sender_id=None,
                        direct_actor=None,
                        inbound_channel="system",
                    ),
                    True,
                )
                return row
            scope = await self.runner.prepare_prompt(
                self.workspace_scopes.for_turn,
                channel=route.channel,
                message_metadata=_prompt_scope_metadata(metadata),
                session_metadata=_prompt_scope_metadata(session.metadata) if session is not None else None,
            )
            # A follow-up cannot inherit another input's tool authority.
            # Leave it for the FIFO worker to run with its own scope.
            if scope != request.workspace_scope:
                return None
            enclosing_non_ordinary = (
                request.inbound_channel == "system"
                or turn_continuation.internal_continuation_inbound(request.metadata)
                or DELIVERY_RUN_META in metadata
                or DELIVERY_RUN_META in request.metadata
                or bool(local_trigger(request.metadata))
                or bool(local_trigger(metadata))
            )
            same_verified_actor = (
                not enclosing_non_ordinary
                and not turn_state.mixed_origin
                and request.direct_actor is not None
                and message.direct_actor is not None
                and message.direct_actor == request.direct_actor
                and message.direct_actor.transport == message.channel
                and message.direct_actor.transport == route.channel
            )
            incoming_sender = message.sender_id or None
            if same_verified_actor:
                merged_sender = (
                    request.sender_id if incoming_sender == request.sender_id else None
                )
                update_request(
                    dataclasses.replace(
                        request,
                        sender_id=merged_sender,
                        direct_actor=request.direct_actor,
                    ),
                    False,
                )
                pending_sender = incoming_sender
                pending_direct = message.direct_actor
            else:
                update_request(
                    dataclasses.replace(
                        request,
                        sender_id=None,
                        direct_actor=None,
                        inbound_channel="system" if enclosing_non_ordinary else request.inbound_channel,
                    ),
                    True,
                )
                pending_sender = None if enclosing_non_ordinary else incoming_sender
                pending_direct = None
            pending_request = RequestContext(
                channel=route.channel,
                chat_id=route.chat_id,
                inbound_channel="system" if enclosing_non_ordinary else message.channel,
                message_id=metadata.get("message_id"),
                session_key=active_session_key,
                session_generation=session.generation if session is not None else None,
                original_user_text=message.content,
                runtime=runtime,
                metadata=dict(metadata),
                attributes=dict(request.attributes),
                sender_id=pending_sender,
                turn_id=request.turn_id,
                workspace=scope.project_path,
                workspace_scope=request.workspace_scope,
                log_content=request.log_content,
                persist_session=request.persist_session,
                direct_actor=pending_direct,
            )
            blocks = await self._resolve_runtime_context_for_request(
                pending_request, tools, include_memory=session is None or session.policy.persist,
            )
            row["content"], runtime_marker = append_runtime_context(user_content, blocks)
            if runtime_marker is not None:
                row["_meta"][RUNTIME_CONTEXT_MESSAGE_META] = runtime_marker
        else:
            update_request(
                dataclasses.replace(
                    request,
                    sender_id=None,
                    direct_actor=None,
                    inbound_channel="system",
                ),
                True,
            )
        followup_id = metadata.get(PENDING_FOLLOWUP_ID_KEY)
        if isinstance(followup_id, str) and followup_id:
            row[PENDING_FOLLOWUP_ID_KEY] = followup_id
        return row

    async def _checkpoint_turn(
        self, session: Session, payload: AgentCheckpoint, *,
        initial_message_count: int, input_persisted_early: bool, history_positions: list[int],
        on_historical_summary_insert: Callable[[int], None] | None = None,
    ) -> None:
        public_payload: dict[str, Any] = dict(payload)
        preceding = Session(key=session.key, policy=session.policy)

        summary = payload.get("summary_checkpoint")
        historical = summary is not None and (
            summary.recovered_batch is not None or summary.transcript_boundary < initial_message_count - 1
        )
        if historical:
            # Its boundary is inside previously persisted rows, not this turn's delta.
            public_payload.pop("summary_checkpoint", None)
        offset = await shield_and_drain(asyncio.to_thread(
            self._append_turn_rows, preceding, payload["preceding_messages"], skip=0,
            boundary=summary.transcript_boundary - initial_message_count if summary and not historical else None,
            input_persisted_early=input_persisted_early,
        ))
        if summary and not historical:
            if offset is None:
                raise ValueError("summary boundary outside checkpoint prefix")
            public_payload["summary_checkpoint"] = {"text": summary.summary, "preceding_offset": offset}
        public_payload["preceding_messages"] = preceding.messages
        public_payload["consumed_followup_ids"] = sorted(preceding.consumed_followup_ids)
        public_payload.pop("provider_state", None)
        previous_state = session.provider_state
        if "provider_state" in payload:
            session.provider_state = payload["provider_state"]
            public_payload[PROVIDER_STATE_CHECKPOINT_VERSION_KEY] = (
                PROVIDER_STATE_CHECKPOINT_VERSION
            )
        try:
            if summary and historical:
                # Publish the fitted historical rows, their summary and the new
                # model-input checkpoint in one owner transaction before send.
                insert_at = await asyncio.to_thread(session.commit_history_summary, summary, history_positions)
                session.metadata[RUNTIME_CHECKPOINT_KEY] = public_payload
                await self.sessions.state.prepare_input(session)
                if on_historical_summary_insert is not None:
                    on_historical_summary_insert(insert_at)
                for i, position in enumerate(history_positions):
                    if position >= insert_at:
                        history_positions[i] += 1
            else:
                await self._set_runtime_checkpoint(session, public_payload)
        except BaseException:
            session.provider_state = previous_state
            raise
        if summary and self._is_public_session(session):
            await self.consolidator.append_summary(session, summary.summary)

    async def _run_agent_loop(
        self,
        transcript_input: TranscriptInput,
        events: EventSink = NO_EVENTS,
        streaming: bool = False,
        *,
        runtime: LLMRuntime,
        session: Session | None = None,
        pending_queue: asyncio.Queue[InboundMessage] | None = None,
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
        on_historical_summary_insert: Callable[[int], None] | None = None,
        on_request_context_change: Callable[[RequestContext], None] | None = None,
    ) -> AgentRunResult:
        settings = self.settings_store.current

        ephemeral = ephemeral or (session is not None and not session.policy.persist)
        # Detached SDK turns can share a durable key without owning that session.
        retain_session_state = (
            commit_session and session is not None and (not ephemeral or not session.policy.persist)
        )

        request_ctx = request_context or RequestContext(
            channel="cli",
            chat_id="direct",
            session_key=session.key if session is not None else None,
            runtime=runtime,
            can_receive_background_results=self._running,
        )
        active_session_key = session.key if session else request_ctx.session_key
        consolidation_session_key = active_session_key or "agent:transient"
        request_metadata = request_ctx.metadata
        effective_scope = request_ctx.workspace_scope or await self.runner.prepare_prompt(
            self.workspace_scopes.for_turn,
            channel=request_ctx.channel,
            message_metadata=_prompt_scope_metadata(request_metadata),
            session_metadata=_prompt_scope_metadata(session.metadata) if session is not None else None,
        )
        include_memory = session is None or session.policy.persist
        effective_tools = tool_view(self._session_tools(tools, session))
        has_cron = effective_tools.has("cron")

        workspace = effective_scope.project_path if request_context is None else request_ctx.workspace
        session_generation = (
            session.generation if session is not None else request_ctx.session_generation
        )
        log_content = (
            request_ctx.log_content and not ephemeral
            and (session is None or session.policy.log_content)
        )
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
        ):
            request_ctx = dataclasses.replace(
                request_ctx,
                workspace=workspace,
                workspace_scope=effective_scope,
                session_generation=session_generation,
                log_content=log_content,
                persist_session=persist_session,
            )
        if on_request_context_change is not None and request_ctx is not request_context:
            on_request_context_change(request_ctx)
        with ExitStack() as turn_scope_stack:
            turn_scope_stack.callback(
                reset_file_states, bind_file_states(self._file_state_store.for_session(active_session_key)),
            )
            turn_scope_stack.callback(reset_request_context, bind_request_context(request_ctx))
            turn_scope_stack.callback(reset_workspace_scope, bind_workspace_scope(effective_scope))
            turn_scope_stack.enter_context(self.context.prompt_scope(effective_scope.project_path))
            transcript_builder = partial(
                self.context.build_transcript,
                channel=request_ctx.channel,
                workspace=effective_scope.project_path,
                include_memory=include_memory,
                has_cron=has_cron,
                mcp_servers=mcp_server_directory(effective_tools),
            )
            hidden_marker = (
                {"kind": "internal_continuation"}
                if initial_message is not None and turn_continuation.internal_continuation_inbound(initial_message.metadata)
                else (initial_message.metadata.get(HIDDEN_HISTORY_META) if initial_message is not None else None)
            )
            if hidden_marker is not None:
                build_transcript = transcript_builder

                def transcript_builder(transcript: TranscriptInput) -> list[dict[str, Any]]:
                    messages = build_transcript(transcript)
                    if transcript.current_message is not None:
                        messages[-1][HIDDEN_HISTORY_META] = hidden_marker
                    return messages

            if not include_memory:
                turn_scope_stack.enter_context(exclude_file_paths(*self.context.private_memory_paths()))
                if not has_cron:
                    # A temporary chat must not seed instructions for a later first-start import.
                    turn_scope_stack.enter_context(exclude_file_paths(
                        self.workspace / "HEARTBEAT.md", self.workspace / "heartbeat.md", writes_only=True,
                    ))
            execution_scope: ExecutionScope | None = None
            if self.execution_policy is not None:
                execution_scope = turn_scope_stack.enter_context(self.execution_policy.scope(
                    active_session_key,
                    session.generation if session is not None else request_ctx.session_generation,
                    persistent=request_ctx.persist_session,
                ))
                if initial_message is not None:
                    execution_scope.consume_inputs((initial_message,))

            turn_state = _ActiveTurnState(request=request_ctx)

            def _update_turn_request(updated: RequestContext, mixed: bool) -> None:
                if mixed:
                    turn_state.mixed_origin = True
                if updated != turn_state.request:
                    turn_state.request = updated
                    bind_request_context(updated)
                    if on_request_context_change is not None:
                        on_request_context_change(updated)

            pending_inputs = PendingInputs(
                queue=pending_queue,
                prepare=partial(
                    self._prepare_injected_input,
                    turn_state=turn_state,
                    update_request=_update_turn_request,
                    runtime=runtime,
                    session=session,
                    tools=effective_tools,
                ),
                consume=execution_scope.consume_inputs if execution_scope is not None else None,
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
                turn_hook_factories=list(hook_factories or []),
                registered_hooks=self._extra_hooks,
                turn_hooks=list(hooks or []),
                ephemeral=ephemeral,
                run_extra_hooks_for_ephemeral=run_extra_hooks_for_ephemeral,
                log_content=request_ctx.log_content,
            ))
            tool_definitions = effective_tools.get_definitions()
            history_positions = list(transcript_input.history_positions)
            if not history_positions and transcript_input.history and session is not None and retain_session_state:
                await self.runner.prepare_prompt(session.get_turn_history, extend_to_user=False, positions=history_positions)
            result = await self.runner.run(AgentRunSpec(
                initial_messages=None,
                reply_target=(
                    (request_ctx.channel, request_ctx.chat_id)
                    if initial_message is not None and (
                        initial_message.is_user_input or DELIVERY_RUN_META in initial_message.metadata
                    ) else None
                ),
                tools=effective_tools,
                runtime=runtime,
                max_iterations=settings.max_tool_iterations,
                max_tool_result_chars=settings.max_tool_result_chars,
                transcript_input=transcript_input,
                transcript_builder=transcript_builder,
                hook=hook,
                concurrent_tools=True,
                # Temporary turns use the governor's bounded in-memory results;
                # never create durable spill files, even before discard/cancellation.
                workspace=None if ephemeral else effective_scope.project_path,
                session_key=session.key if session else None,
                provider_retry_mode=settings.provider_retry_mode,
                checkpoint_callback=(
                    partial(
                        self._checkpoint_turn, session,
                        initial_message_count=transcript_input.message_count,
                        input_persisted_early=input_persisted_early, history_positions=history_positions,
                        on_historical_summary_insert=on_historical_summary_insert,
                    ) if session is not None and retain_session_state else None
                ),
                consolidate_history=partial(
                    self.consolidator.summarize_history,
                    runtime=runtime,
                    session_key=consolidation_session_key,
                    tools=tool_definitions,
                    saved_session=session if retain_session_state else None,
                ),
                consolidate_provider_compaction=partial(
                    self.consolidator.summarize_provider_compaction,
                    runtime=runtime,
                    session_key=consolidation_session_key,
                    tools=tool_definitions,
                    persist=False,  # Journal only when the checkpoint has committed.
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
        if session is not None and retain_session_state:
            session.provider_state = result.provider_state
        if result.stop_reason == "max_iterations":
            logger.warning("Max iterations ({}) reached", settings.max_tool_iterations)
        if result.stop_reason == "max_iterations" or result.pending_stream_content is not None:
            # Push final content through stream so streaming channels (e.g. Feishu)
            # update the card instead of leaving it empty.
            if events.publish is not None and streaming and not result.reply_delivered:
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
                (result.error or result.failure_error_kind or "unknown")[:200] if request_ctx.log_content else "[content hidden]",
            )
        return result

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

    async def run(self) -> None:
        """Run the agent loop, dispatching messages as tasks to stay responsive to /stop."""
        self._running = True
        try:
            logger.info("Agent loop started")

            while self._running:
                try:
                    # Keep dequeue and admission in this task. wait_for would
                    # dequeue in another task, leaving a false-idle handoff gap.
                    async with asyncio.timeout(1.0):
                        msg = await self.bus.consume_inbound()
                except asyncio.TimeoutError:
                    # Storage may wait behind a turn that /stop needs to cancel.
                    if self._idle_compact_check_due(time.monotonic()):
                        self.schedule_background(self._check_expired_sessions_if_due())
                    continue
                except asyncio.CancelledError:
                    # Preserve real task cancellation so shutdown can complete cleanly.
                    # Only ignore non-task CancelledError signals that may leak from integrations.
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
        # Mid-turn injection bypasses _dispatch_one. Admit before joining an
        # active queue; admission may cancel its worker and release the queue.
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

    def maintenance(self) -> AbstractContextManager[None]:
        """Close task intake only when this runtime's accepted work is finished.

        The gateway shares the bus gate with cron and local trigger intake.
        This does not stop other processes or channel/configuration writes;
        those must be shut down before an updater takes a data backup.
        """
        return self.bus.admission.pause_if_idle(self._has_pending_work)

    def _has_pending_work(self) -> bool:
        return bool(
            self.bus.inbound_size or self._pending_queues
            or self.bus.has_pending_events or self._active_tasks or self._background_tasks
            or self._close_lock.locked()
            or self._exec_session_manager.has_pending_work
            or self.subagents.has_pending_work
        )

    def preserve_inflight_turns_on_shutdown(self) -> None:
        """Keep durable checkpoints when the owning gateway exits.

        Normal cancellation intentionally materializes partial output so a
        user-stopped turn leaves a readable conversation.  Gateway lifecycle
        shutdown is different: RecoveryCoordinator needs the checkpoint intact
        to safely offer the unfinished turn for explicit continuation later.
        """
        self._preserve_inflight_turns_on_shutdown = True

    async def _prepare_followup(self, inbox: SessionInbox, msg: InboundMessage) -> InboundMessage | None:
        if self._automation_turns.should_defer(msg):
            inbox.defer(msg)
            return None
        if not self._can_inject_message(msg):
            return msg
        followup_id = await self.sessions.state.queue_followup(msg.session_key, msg)
        if followup_id is None:
            return msg
        pending_msg = dataclasses.replace(
            msg,
            metadata={
                **msg.metadata,
                PENDING_FOLLOWUP_ID_KEY: followup_id,
            },
        )
        return pending_msg

    async def enqueue_if_idle(self, message: InboundMessage, prepare: Callable[[], Awaitable[bool]]) -> bool:
        """If idle, run prepare and enqueue the input iff requested. Return False only if busy."""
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

    async def _enqueue_session_message(self, msg: InboundMessage) -> None:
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
                    log_content = session is None or (
                        session.policy.persist and session.policy.log_content
                    )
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
        # End admission before publishing any cancellation notifications. Those
        # callbacks can yield to another submitter for the same session key.
        self._pending_queues.detach(session_key, pending)
        for item in pending.drain():
            self._automation_turns.complete(item, error=error)
            self.subagents.complete_turn(item, error=error)
            if item.channel != "system" and self.commands.requires_session_queue(command_text(item)):
                delivery = self.turn_delivery_factory.unrouted(item, session_key)
                await delivery.complete(None, publish_completion=True)

    async def _dispatch_one(
        self,
        msg: InboundMessage,
        pending: asyncio.Queue[InboundMessage],
    ) -> None:
        session_key = msg.session_key
        # The request context is reset before errors reach this boundary, and
        # discard may evict the session while a turn is still unwinding.
        session = self.sessions.state.peek_header(session_key)
        log_content = session is None or (
            session.policy.persist and session.policy.log_content
        )
        recovery_task_registered = False
        recovery_admission = self._recovery_admission
        current_task: asyncio.Task[Any] | None = None
        lock = self._get_session_lock(session_key)
        is_subagent_turn = isinstance(msg.metadata.get(SUBAGENT_RUN_META), str) and bool(
            msg.metadata.get(SUBAGENT_RUN_META)
        )
        gate = nullcontext() if is_subagent_turn else (self._concurrency_gate or nullcontext())

        delivery = self.turn_delivery_factory.unrouted(msg, session_key)
        silent_route = delivery.route.channel == "subagent"
        processing = False
        skip_idle = silent_route
        try:
            async with AsyncExitStack() as execution:
                try:
                    if recovery_admission is not None:
                        recovery_id = msg.metadata.get(RECOVERY_INBOUND_METADATA_KEY)
                        if isinstance(recovery_id, str) and recovery_id:
                            current_task = asyncio.current_task()
                            if current_task is not None:
                                recovery_admission.register_recovery_task(session_key, current_task)
                                recovery_task_registered = True
                        if not await recovery_admission.admit(msg):
                            logger.info("Skipped stale recovery for session {}", session_key)
                            self._automation_turns.complete(
                                msg,
                                error=AutomationTurnError("turn was rejected by recovery admission"),
                            )
                            self.subagents.complete_turn(
                                msg, error="turn was rejected by recovery admission",
                            )
                            return
                    await execution.enter_async_context(lock)
                    await execution.enter_async_context(gate)
                    session = await self.sessions.state.read_replay(session_key)
                    if msg.session_generation is not None and (
                        session is None or session.generation != msg.session_generation
                    ):
                        skip_idle = True
                        self._automation_turns.complete(
                            msg,
                            error=AutomationTurnError("required session generation was replaced"),
                        )
                        self.subagents.complete_turn(
                            msg, error="required session generation was replaced",
                        )
                        return
                    processing = True
                    delivery = self.turn_delivery_factory.create(
                        msg,
                        session_key,
                        enable_stream=True,
                    )
                    silent_route = delivery.route.channel == "subagent"
                    if silent_route:
                        skip_idle = True
                    response = await self._process_message(
                        msg,
                        pending_queue=pending,
                        delivery=delivery,
                        session=session,
                    )
                    failure = await delivery.complete(response, publish_completion=not silent_route)
                    if response is not None and delivery.after_command_reply:
                        delivery.after_command_reply()
                    self._automation_turns.complete(
                        msg, response=response, error=AutomationTurnError(failure) if failure else None,
                    )
                except asyncio.CancelledError as exc:
                    logger.info("Task cancelled for session {}", session_key)
                    if not processing:
                        if self.commands.requires_session_queue(command_text(msg)):
                            await delivery.complete(None, publish_completion=True)
                        raise
                    if delivery.completed:
                        raise exc
                    try:
                        await delivery.abort_stream()
                    except Exception:
                        logger.opt(exception=log_content).debug(
                            "Could not close stream for cancelled session {}",
                            session_key,
                        )
                    # An explicit turn stop materializes partial context so
                    # the next prompt can see completed tool results.  Gateway
                    # shutdown keeps the durable checkpoint untouched instead,
                    # allowing RecoveryCoordinator to offer Continue safely.
                    if (
                        self._pending_queues.is_discarding(session_key)
                        or self._preserve_inflight_turns_on_shutdown
                    ):
                        raise exc
                    generation = delivery.delivery_message.session_generation
                    try:
                        session = await self.sessions.state.read_replay(session_key)
                        if session is None or (generation is not None and session.generation != generation):
                            self.runtime_event_publisher.clear_turn(session_key, run_id=delivery.run_id)
                            skip_idle = True
                            raise exc
                        restore_runtime_checkpoint(session)
                        await self.sessions.state.finish_turn(session)
                        logger.info("Saved cancelled turn for session {}", session_key)
                    except SessionConflictError:
                        current = await self.sessions.state.read_header(session_key)
                        if current is None or (generation is not None and current.generation != generation):
                            self.runtime_event_publisher.clear_turn(session_key, run_id=delivery.run_id)
                            skip_idle = True
                            raise asyncio.CancelledError() from None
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
                    raise exc
                except Exception as exc:
                    try:
                        if isinstance(exc, SessionConflictError):
                            current = await self.sessions.state.read_header(session_key)
                            generation = delivery.delivery_message.session_generation
                            if current is None or (generation is not None and current.generation != generation):
                                self.runtime_event_publisher.clear_turn(session_key, run_id=delivery.run_id)
                                skip_idle = True
                                return
                        logger.opt(exception=log_content).error(
                            "Error processing message for session {}", session_key,
                        )
                        if not silent_route:
                            await delivery.fail(exc, publish_completion=True)
                    finally:
                        # A deleted session or failed notice delivery must not strand the automation caller.
                        self._automation_turns.complete(msg, error=exc)
                        self.subagents.complete_turn(msg, error=exc)
                finally:
                    if (processing or delivery.completed) and not skip_idle:
                        await delivery.idle()
        finally:
            if (
                recovery_task_registered
                and current_task is not None
                and recovery_admission is not None
            ):
                recovery_admission.unregister_recovery_task(session_key, current_task)

    async def aclose(self) -> None:
        """Stop active work, then close resources owned by the agent loop.

        Resource teardown must still run if cancellation interrupts task draining.
        Gateway shutdown deliberately bounds this coroutine, so keeping the cleanup
        phase in ``finally`` prevents a timed-out background task from leaving
        subprocess transports alive after the event loop closes.
        """
        # The loop closes itself from ``run()`` while application shutdown also
        # performs a guaranteed final close. Serialize those owners so they cannot
        # tear down the same resources concurrently.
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
        active_tasks = tuple({task for tasks in active_task_groups.values() for task in tasks})
        active_tasks = tuple(task for task in active_tasks if task is not current_task)
        self._request_worker_cancellation(active_tasks)
        try:
            if active_tasks:
                await asyncio.shield(asyncio.gather(*active_tasks, return_exceptions=True))
            for key, tasks in tuple(active_task_groups.items()):
                for task in tuple(tasks):
                    if task.done():
                        self._active_task_done(key, tasks, task)
            for key, pending in pending_queues.items():
                if self._pending_queues.get(key) is pending:
                    await self._cancel_pending_messages(key, pending, asyncio.CancelledError())
            await self._pending_queues.wait_for_controls()
            # A scan can schedule archival while shutdown waits for it.
            while self._background_tasks:
                tasks = tuple(self._background_tasks)
                await asyncio.gather(*tasks, return_exceptions=True)
                # Already-complete tasks may return before their done callbacks run.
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
        """Schedule a coroutine as a tracked background task (drained on shutdown)."""
        try:
            self.bus.admission.check()
        except RuntimeMaintenanceError:
            coro.close()
            raise
        task = asyncio.create_task(coro)
        self._background_tasks.add(task)
        task.add_done_callback(self._background_task_done)

    def stop(self) -> None:
        """Stop the agent loop."""
        self._running = False
        logger.info("Agent loop stopping")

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
    ) -> OutboundMessage | None:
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
        t0 = time.time()
        ctx = TurnContext(
            msg=msg,
            session=session,
            session_key=key,
            turn_id=f"{key}:{time.time_ns()}",
            runtime=runtime,
            kind=kind,
            delivery=delivery,
            original_user_text=(
                None
                if kind is TurnKind.SYSTEM
                or turn_continuation.internal_continuation_inbound(msg.metadata)
                else msg.content
            ),
            turn_wall_started_at=t0,
            events=output_events(
                default=delivery.events,
                on_progress=on_progress,
                on_stream=on_stream,
                on_stream_end=on_stream_end,
            ),
            streaming=on_stream is not None or delivery.streaming,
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
        # A streaming callback may be present even when the final text comes from a
        # non-streaming recovery. Only the last completed segment can suppress the
        # regular outbound message.
        if ctx.streaming:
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

        with logger.contextualize(turn_id=ctx.turn_id, session_key=ctx.session_key):
            await self._run_turn_stage(ctx, "restore", self._restore_turn)
            await self._run_turn_stage(ctx, "compact", self._compact_session)
            if await self._run_turn_stage(ctx, "command", self._dispatch_command):
                self._log_turn_completion(ctx, outcome="command")
                return ctx.outbound
            scope = await self.runner.prepare_prompt(
                self.workspace_scopes.for_turn,
                channel=ctx.delivery.route.channel,
                message_metadata=_prompt_scope_metadata(ctx.msg.metadata),
                session_metadata=_prompt_scope_metadata(ctx.session.metadata),
            )
            with self.context.prompt_scope(scope.project_path):
                await self._run_turn_stage(ctx, "build", partial(self._build_turn, scope=scope))
                try:
                    await self._run_turn_stage(ctx, "run", self._run_turn)
                except (ArchiveError, ContextWindowExceededError):
                    # A rejected context ends this run. Materialize its durable progress;
                    # storage failures and shutdown retain their recovery checkpoints.
                    if ctx.commit_session and not ctx.ephemeral:
                        failed = await self.sessions.state.read(ctx.session_key)
                        if failed is not None and failed.generation == ctx.session.generation:
                            if restore_runtime_checkpoint(failed) or restore_pending_interruption(failed):
                                await self.sessions.state.finish_turn(failed)
                    raise
            await self._run_turn_stage(ctx, "save", self._persist_turn)
            await self._run_turn_stage(ctx, "respond", self._prepare_outbound)
            self.subagents.complete_turn(
                ctx.msg,
                final_content=ctx.final_content,
                stop_reason=ctx.stop_reason,
                error=(ctx.failure_error_kind if ctx.msg.metadata.get(BACKGROUND_CHECK_META) else None)
                or ctx.failure_message,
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
            log_content = (
                not ctx.ephemeral
                and ctx.session.policy.persist
                and ctx.session.policy.log_content
            )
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
            and not ctx.ephemeral
            and ctx.session.policy.persist
            and ctx.session.policy.log_content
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

    def _assemble_outbound(
        self,
        msg: InboundMessage,
        final_content: str,
        streamed_content: bool,
        *,
        turn_latency_ms: int | None = None,
    ) -> OutboundMessage | None:
        event = None
        meta = dict(msg.metadata)
        if streamed_content:
            event = StreamedResponseEvent()
        if turn_latency_ms is not None:
            meta["latency_ms"] = int(turn_latency_ms)

        return OutboundMessage(
            channel=msg.channel,
            chat_id=msg.chat_id,
            content=final_content,
            event=event,
            metadata=meta,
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

        if ctx.kind is TurnKind.SYSTEM:
            logger.info("Processing system message from {}", msg.sender_id)
        elif session.policy.log_content and not ctx.ephemeral:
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
            # Shortcut commands skip BUILD and SAVE, so we must persist the
            # turn here so WebUI history hydration after turn_end sees the
            # message.  Mark messages with _command so get_history can filter
            # them out of LLM context. Commands that clear the session or
            # leave its archive untouched can return a receipt without writing here.
            if cmd_ctx.record_exchange and ctx.commit_session:
                ctx.input_persisted_early = await self._persist_user_message_early(
                    ctx.msg, session, _command=True
                )
                session.add_message(
                    "assistant", message_text(result), _command=True
                )
                self._clear_pending_user_turn(session)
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
            if (not ctx.ephemeral or not session.policy.persist) and ctx.kind is TurnKind.USER:
                session.provider_state = ctx.provider_state
                staged_provider_state = True
        elif stored_state is not None:
            session.provider_state = None
        ctx.turn_message_start = session.total_message_count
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


    async def _run_turn(self, ctx: TurnContext) -> None:
        runtime = ctx.require_runtime()
        ctx.run_started_at = time.time()
        await ctx.delivery.running(started_at=ctx.run_started_at)
        assert ctx.transcript_input is not None
        def _shift_turn_start(insert_at: int) -> None:
            if insert_at <= ctx.turn_message_start:
                ctx.turn_message_start += 1

        def _sync_request_context(updated: RequestContext) -> None:
            ctx.request_context = updated

        result = await self._run_agent_loop(
            ctx.transcript_input,
            runtime=runtime,
            streaming=ctx.streaming,
            session=ctx.session,
            pending_queue=ctx.pending_queue,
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
            on_historical_summary_insert=_shift_turn_start,
            on_request_context_change=_sync_request_context,
        )
        ctx.final_content = result.final_content
        ctx.all_messages = result.messages
        ctx.summary_checkpoint = result.summary_checkpoint
        ctx.provider_compaction_applied = result.provider_compaction_applied
        if not ctx.ephemeral and result.usage is not None:
            ctx.session.metadata["_archive_input_digest"] = result.archive_input_digest
        ctx.stop_reason = result.stop_reason
        ctx.failure_error_kind = result.failure_error_kind
        ctx.failure_message = result.error
        ctx.suppress_response = result.reply_delivered
        ctx.usage = result.usage
        ctx.delivery.record_usage(result.round_usages)

    async def _persist_turn(self, ctx: TurnContext) -> None:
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
            summary = None  # This historical cut was already committed before dispatch.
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
            # The next request must rebuild from the portable checkpoint;
            # the opaque continuation predates that transcript rewrite.
            session.provider_state = None
        self._clear_pending_user_turn(session)
        self._clear_runtime_checkpoint(session)
        if ctx.commit_session:
            await self.sessions.state.finish_turn(session)
        if not ctx.ephemeral:
            await self.runtime_event_publisher.session_turn_persisted(
                ctx.msg,
                ctx.session_key,
                turn_id=ctx.turn_id,
                attributes=ctx.attributes,
            )
            if self._persisted_turn_observers and ctx.commit_session and session.policy.persist:
                req_ctx = ctx.request_context
                eff_inbound = (
                    req_ctx.inbound_channel or ctx.msg.channel
                    if req_ctx is not None
                    else ctx.msg.channel
                )
                record = PersistedTurnRecord(
                    channel=ctx.delivery.route.channel,
                    inbound_channel=eff_inbound,
                    is_user_input=ctx.msg.is_user_input and eff_inbound != "system",
                    has_user_text=ctx.original_user_text is not None,
                    session_key=ctx.session_key,
                    session_generation=session.generation,
                    correlation_turn_id=(
                        req_ctx.turn_id
                        if req_ctx is not None and req_ctx.turn_id
                        else ctx.turn_id
                    ),
                    sender_id=(
                        req_ctx.sender_id
                        if req_ctx is not None
                        else (ctx.msg.sender_id or None)
                    ),
                    metadata=req_ctx.metadata if req_ctx is not None else ctx.msg.metadata,
                    persist_session=True,
                    is_public_session=self._is_public_session(session),
                    workspace=req_ctx.workspace if req_ctx is not None else None,
                    load_public_messages=partial(
                        _extract_public_turn_messages,
                        session,
                        ctx.turn_message_start,
                    ),
                    direct_actor=req_ctx.direct_actor if req_ctx is not None else None,
                )
                for observer in list(self._persisted_turn_observers):
                    try:
                        observer(record)
                    except Exception:
                        logger.exception("Persisted turn observer failed")

    async def _prepare_outbound(self, ctx: TurnContext) -> None:
        failure = ctx.delivery.record_stop_reason(
            ctx.stop_reason,
            failure_error_kind=ctx.failure_error_kind,
            failure_message=ctx.failure_message,
        )
        if ctx.suppress_response or ctx.delivery.route.channel == "subagent":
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
            ctx.outbound = self._assemble_outbound(
                ctx.delivery.delivery_message,
                cast(str, ctx.final_content),
                ctx.streamed_content,
                turn_latency_ms=ctx.turn_latency_ms,
            )
        if ctx.ephemeral and ctx.outbound is not None:
            ctx.outbound.metadata["_stop_reason"] = ctx.stop_reason

    def _redact_persisted_tool_images(
        self,
        content: list[object],
    ) -> list[object]:
        filtered: list[object] = []
        for block in content:
            if not isinstance(block, dict):
                filtered.append(block)
                continue

            block_data = cast(dict[str, Any], block)
            image_url = cast(dict[str, Any], block_data.get("image_url", {}))
            if block_data.get("type") == "image_url" and str(
                image_url.get("url", "")
            ).startswith("data:image/"):
                internal_meta = cast(dict[str, Any], block_data.get("_meta") or {})
                path = cast(str, internal_meta.get("path", ""))
                reference = {"type": "text", "text": image_placeholder_text(path)}
                if not filtered or filtered[-1] != reference:
                    filtered.append(reference)
                continue

            filtered.append(block_data)

        return filtered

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
        if summary_checkpoint is not None and summary_checkpoint.recovered_batch is not None:
            summary_checkpoint = None  # Already committed against the previous turn's rows.
        boundary = self._append_turn_rows(
            session, messages, skip, boundary=summary_checkpoint.transcript_boundary if summary_checkpoint else None,
            input_persisted_early=input_persisted_early, turn_latency_ms=turn_latency_ms, store_images=store_images,
        )
        if summary_checkpoint is not None and boundary is not None:
            session.commit_summary_checkpoint(summary_checkpoint.summary, insert_at=boundary)

    def _append_turn_rows(
        self, session: Session, messages: list[dict[str, Any]], skip: int, *, boundary: int | None,
        input_persisted_early: bool, turn_latency_ms: int | None = None, store_images: bool = True,
    ) -> int | None:
        """Append model rows and map a model boundary to its position in the saved transcript."""
        if boundary is not None and not skip - 1 <= boundary <= len(messages):
            logger.warning("Ignoring invalid summary boundary {} for {}", boundary, session.key)
            boundary = None
        replay_messages = session.replay_messages()
        declared_tool_call_ids = {
            str(tc["id"])
            for m in replay_messages
            if m.get("role") == "assistant"
            for tc_value in cast(Iterable[object], m.get("tool_calls") or [])
            if isinstance(tc_value, dict)
            for tc in (cast(dict[str, Any], tc_value),)
            if tc.get("id")
        }
        fulfilled_tool_call_ids = {
            str(m["tool_call_id"])
            for m in replay_messages
            if m.get("role") == "tool" and m.get("tool_call_id")
        }
        last_assistant_idx: int | None = None
        saved_followup_ids: set[str] = set()
        # A boundary just before the current input leaves that input in replay.
        insert_at = session.total_message_count - int(input_persisted_early) if boundary == skip - 1 else None
        for message_index, message in enumerate(messages[skip:], start=skip):
            if message_index == boundary:
                insert_at = session.total_message_count

            entry = persisted_message(message)
            followup_id = entry.pop(PENDING_FOLLOWUP_ID_KEY, None)
            role, content = entry.get("role"), entry.get("content")
            if role == "assistant" and not content and not entry.get("tool_calls"):
                continue  # skip empty assistant messages — they poison session context
            if role == "tool":
                tool_call_id = entry.get("tool_call_id")
                tool_call_id_str = str(tool_call_id) if tool_call_id else ""
                if (
                    not tool_call_id_str
                    or tool_call_id_str not in declared_tool_call_ids
                    or tool_call_id_str in fulfilled_tool_call_ids
                ):
                    # Undeclared tool results corrupt future provider requests.
                    logger.warning(
                        "Dropping invalid tool result {} from session {} during persistence",
                        tool_call_id_str or "(missing id)",
                        session.key,
                    )
                    continue
                fulfilled_tool_call_ids.add(tool_call_id_str)
                # Preserve model-visible text for replay; redact only inline images.
                if isinstance(content, list):
                    filtered = self._redact_persisted_tool_images(
                        cast(list[object], content),
                    )
                    if not filtered:
                        # Preserve the tool_call/result pair after block filtering.
                        filtered = [
                            {"type": "text", "text": "[tool result omitted during persistence]"}
                        ]
                    entry["content"] = filtered
            elif role == "user" and isinstance(content, list):
                if not content:
                    continue
                entry["content"] = persist_user_image_blocks(
                    cast(list[object], content), store_images=store_images and session.policy.persist,
                )
            entry.setdefault("timestamp", datetime.now().isoformat())
            session.messages.append(entry)
            if role == "user" and isinstance(followup_id, str) and followup_id:
                saved_followup_ids.add(followup_id)
            if role == "assistant":
                last_assistant_idx = len(session.messages) - 1
                declared_tool_call_ids.update(
                    str(tc["id"])
                    for tc_value in cast(
                        Iterable[object],
                        entry.get("tool_calls") or [],
                    )
                    if isinstance(tc_value, dict)
                    for tc in (cast(dict[str, Any], tc_value),)
                    if tc.get("id")
                )
        if turn_latency_ms is not None and last_assistant_idx is not None:
            session.messages[last_assistant_idx]["latency_ms"] = int(turn_latency_ms)
        session.consumed_followup_ids |= saved_followup_ids
        session.updated_at = datetime.now()
        return session.total_message_count if boundary == len(messages) else insert_at

    async def _set_runtime_checkpoint(
        self,
        session: Session,
        payload: dict[str, Any],
    ) -> None:
        await self.sessions.state.checkpoint_view(session, payload)

    def _mark_pending_user_turn(self, session: Session) -> None:
        session.metadata[PENDING_USER_TURN_KEY] = True

    def _clear_pending_user_turn(self, session: Session) -> None:
        session.metadata.pop(PENDING_USER_TURN_KEY, None)

    def _clear_runtime_checkpoint(self, session: Session) -> None:
        session.metadata.pop(RUNTIME_CHECKPOINT_KEY, None)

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
        """Process an external message directly and return the outbound payload.

        ``ephemeral`` skips Memory journaling and extra hooks. SDK temporary
        turns also supply a non-persistent policy for a detached session.
        """
        if channel == "system":
            raise ValueError("channel 'system' is reserved for internal messages")
        msg = InboundMessage(
            channel=channel, sender_id=sender_id, chat_id=chat_id,
            content=content, media=media or [],
        )
        # Share the dispatch lock so direct calls serialize with bus turns.
        lock = self._get_session_lock(session_key)
        with self.bus.admission.activity():
            temporary_parent = False
            delivery: TurnDelivery | None = None
            try:
                async with lock:
                    kwargs: dict[str, Any] = {
                        "session_key": session_key,
                        "on_progress": on_progress,
                        "on_stream": on_stream,
                        "on_stream_end": on_stream_end,
                        "ephemeral": ephemeral,
                    }
                    if _session_policy is not None:
                        # Isolate per-run state before any early save or checkpoint;
                        # the cached conversation must survive a temporary SDK turn.
                        session = (await self.sessions.state.read_replay(session_key) or Session(key=session_key)
                                   if not _session_policy.persist
                                   else await self.sessions.state.get_replay(session_key))
                        temporary_parent = not _session_policy.persist and not session.persisted
                        session.policy = SessionPolicy(
                            persist=session.policy.persist and _session_policy.persist,
                            log_content=session.policy.log_content and _session_policy.log_content,
                            disabled_tools=session.policy.disabled_tools | _session_policy.disabled_tools,
                        )
                        kwargs["session"] = session
                        kwargs["commit_session"] = session.policy.persist
                    if _run_extra_hooks_for_ephemeral:
                        kwargs["run_extra_hooks_for_ephemeral"] = True
                    if hooks is not None:
                        kwargs["hooks"] = hooks
                    if hook_factories is not None:
                        kwargs["hook_factories"] = hook_factories
                    if tools is not None:
                        kwargs["tools"] = tools
                    if runtime is not None:
                        kwargs["runtime"] = runtime
                    if on_runtime_admitted is not None:
                        kwargs["on_runtime_admitted"] = on_runtime_admitted
                    if attributes is not None:
                        kwargs["attributes"] = dict(attributes)
                    delivery = self.turn_delivery_factory.create(msg, session_key)
                    kwargs["delivery"] = delivery
                    try:
                        response = await self._process_message(msg, **kwargs)
                        if response is not None and delivery.after_command_reply:
                            delivery.after_command_reply()
                        return as_text_message(response) if response is not None else None
                    finally:
                        if temporary_parent:
                            parent = self.sessions.state.peek_header(session_key)
                            if parent is not None and not parent.policy.persist:
                                await self.sessions.state.delete(session_key, expected_generation=parent.generation)
            finally:
                await self.runtime_event_publisher.run_status_changed(msg, session_key, "idle")
                if delivery is not None:
                    self.runtime_event_publisher.clear_turn(session_key, run_id=delivery.run_id)

    def _get_session_lock(self, session_key: str) -> asyncio.Lock:
        lock = self._session_locks.get(session_key)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[session_key] = lock
        return lock
