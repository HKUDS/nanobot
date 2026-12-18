from __future__ import annotations

import asyncio
import hashlib
import inspect
import random
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable
from contextlib import suppress
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

from loguru import logger

from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    CommandResultEvent,
    ProgressEvent,
    RetryWaitEvent,
    RuntimeModelUpdatedEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    TurnFailureNotice,
    replace_outbound_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels._setup import channel_setup_spec
from nanobot.channels.base import BaseChannel
from nanobot.channels.contracts import (
    channel_default_config,
    channel_instance_specs,
    channel_runtime_name,
    resolve_channel_action_target,
)
from nanobot.channels.input_buffer import InputBuffer
from nanobot.channels.outbox import RETRY_SECONDS, DeliveryOutbox
from nanobot.channels.reply_images import is_reply
from nanobot.channels.turn_notices import turn_failure_notice_text
from nanobot.command.results import command_result
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import Config, DebounceConfig
from nanobot.security.workspace_access import WorkspaceScopeResolver
from nanobot.security.workspace_policy import resolve_allowed_path
from nanobot.utils.restart import (
    RestartNotice,
    consume_restart_notice_from_env,
    restart_completed_line,
)

if TYPE_CHECKING:
    import socket

    from nanobot.agent.subagent import SubagentService
    from nanobot.cron.service import CronService
    from nanobot.session.automation_spec import PendingAutomationLookup
    from nanobot.session.manager import SessionManager
    from nanobot.triggers.local_store import LocalTriggerStore
    from nanobot.webui.gateway_services import EnqueueIfIdle
    from nanobot.webui.settings_apply import SettingsApplyState


def _default_webui_dist() -> Path | None:
    try:
        import nanobot.web as web_pkg  # type: ignore[import-not-found]
    except ImportError:
        return None
    candidate = Path(web_pkg.__file__).resolve().parent / "dist"
    return candidate if candidate.is_dir() else None


_SEND_RETRY_DELAYS = (1, 2, 4)
_OUTBOUND_CONCURRENCY = 32
_OUTBOUND_PENDING_LIMIT = 256
_OUTBOUND_BATCH_LIMIT = 32
_RESTART_NOTICE_START_TIMEOUT_S = 30.0
_RESTART_NOTICE_START_POLL_S = 0.25
ORIGIN_REPLY_FINGERPRINTS_MAX_SIZE = 1000

_BOOL_CAMEL_ALIASES: dict[str, str] = {
    "send_progress": "sendProgress",
    "send_tool_hints": "sendToolHints",
    "show_reasoning": "showReasoning",
    "show_compaction_notices": "showCompactionNotices",
}

def _default_channel_config(name: str) -> dict[str, Any] | None:
    from nanobot.channels.registry import load_channel_plugin

    plugin = load_channel_plugin(name)
    if not plugin.default_enabled:
        return None
    return channel_default_config(plugin)


class ChannelManager:
    """
    Manages chat channels and coordinates message routing.

    Responsibilities:
    - Initialize enabled channels (Telegram, WhatsApp, etc.)
    - Start/stop channels
    - Route outbound messages
    """

    def __init__(
        self,
        config: Config,
        bus: MessageBus,
        *,
        session_manager: "SessionManager | None" = None,
        settings_store: SettingsStore | None = None,
        cron_service: CronService | None = None,
        local_trigger_store: LocalTriggerStore | None = None,
        webui_runtime_model_name: Callable[[], str | None] | None = None,
        webui_refresh_runtime_config: Callable[[], None] | None = None,
        webui_apply_state: SettingsApplyState | None = None,
        webui_pending_automations_for_session: PendingAutomationLookup | None = None,
        webui_static_dist: bool = True,
        webui_socket: socket.socket | None = None,
        webui_runtime_surface: str = "browser",
        webui_runtime_capabilities: dict[str, Any] | None = None,
        webui_mcp_runtime_snapshot: Callable[[], MCPRuntimeSnapshot] | None = None,
        webui_mcp_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        webui_mcp_apply_proxy: Callable[[str, str], None] | None = None,
        webui_image_generation_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        webui_skill_state_action: Callable[[set[str]], None] | None = None,
        webui_request_gateway_stop: Callable[[], None] | None = None,
        webui_recovery_action: (
            Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None
        ) = None,
        webui_discard_session: Callable[[str], Awaitable[None]] | None = None,
        webui_subagent_service: SubagentService | None = None,
        enqueue_if_idle: EnqueueIfIdle | None = None,
        is_session_busy: Callable[[str], bool] | None = None,
        config_path: Path | None = None,
    ):
        if config_path is None:
            from nanobot.config.loader import get_config_path

            config_path = get_config_path()
        self.config = config
        self._settings_store = settings_store or SettingsStore.from_defaults(config.agents.defaults)
        self._config_path = config_path.expanduser().resolve(strict=False)
        self.bus = bus
        self._session_manager = session_manager
        self._cron_service = cron_service
        self._local_trigger_store = local_trigger_store
        self._webui_runtime_model_name = webui_runtime_model_name
        self._webui_refresh_runtime_config = webui_refresh_runtime_config
        self._webui_apply_state = webui_apply_state
        self._webui_pending_automations_for_session = webui_pending_automations_for_session
        self._webui_static_dist = webui_static_dist
        self._webui_socket = webui_socket
        self._webui_runtime_surface = webui_runtime_surface
        self._webui_runtime_capabilities = dict(webui_runtime_capabilities or {})
        self._webui_mcp_runtime_snapshot = webui_mcp_runtime_snapshot
        self._webui_mcp_reload = webui_mcp_reload
        self._webui_mcp_apply_proxy = webui_mcp_apply_proxy
        self._webui_image_generation_reload = webui_image_generation_reload
        self._webui_skill_state_action = webui_skill_state_action
        self._webui_recovery_action = webui_recovery_action
        self._webui_request_gateway_stop = webui_request_gateway_stop
        self._webui_discard_session = webui_discard_session
        self._webui_subagent_service = webui_subagent_service
        self._enqueue_if_idle = enqueue_if_idle
        self.channels: dict[str, BaseChannel] = {}
        self._channel_owners: dict[str, str] = {}
        self._channel_runtime_specs: dict[str, tuple[str, str]] = {}
        self._channel_errors: dict[str, str] = {}
        self._channel_tasks: dict[str, asyncio.Task[None]] = {}
        self._dispatch_task: asyncio.Task[None] | None = None
        self._restart_notice_task: asyncio.Task[None] | None = None
        self._outbound_tasks: dict[asyncio.Task[None], tuple[str, str]] = {}
        self._outbound_tails: dict[tuple[str, str], asyncio.Task[None]] = {}
        self._outbound_batches: dict[tuple[str, str], list[OutboundMessage]] = {}
        self._outbound_pending: list[OutboundMessage] = []
        self._outbound_dispatching = False
        self._outbound_slots = asyncio.Semaphore(_OUTBOUND_PENDING_LIMIT)
        self._outbound_sends = asyncio.Semaphore(_OUTBOUND_CONCURRENCY)
        self._stopping_channels: set[str] = set()
        self._started = False
        self._origin_reply_fingerprints: OrderedDict[tuple[str, str, str], str] = OrderedDict()
        self._data_dir = config.runtime_data_dir or self._config_path.parent
        self._outbox = DeliveryOutbox(self._data_dir / "delivery" / "outbox.sqlite3")
        self._scheduled_deliveries: set[str] = set()
        self.bus.prepare_outbound = self._prepare_outbound

        self._input_buffer = InputBuffer(self.bus, is_session_busy)
        self._init_channels()
        self._remove_delivery_check: Callable[[], None] | None = (
            self.bus.admission.register_pending_work(lambda: self.has_pending_delivery or self._input_buffer.pending)
        )

    def _apply_channel_settings(self, config: Config, paths: frozenset[str]) -> frozenset[str]:
        return self._settings_store.apply_config(config, paths & {"agents.defaults.tool_hint_max_length"})

    def _channel_section(
        self,
        name: str,
        *,
        default_enabled: bool,
        default_sections: dict[str, Any] | None = None,
    ) -> Any:
        section = getattr(self.config.channels, name, None)
        if section is not None or not default_enabled:
            return section
        if default_sections is None:
            return _default_channel_config(name)
        if name not in default_sections:
            default = _default_channel_config(name)
            if default is not None:
                default_sections[name] = default
        return default_sections.get(name)

    def _build_channel(
        self,
        cls: type[BaseChannel],
        section: Any,
        *,
        runtime_name: str | None = None,
    ) -> BaseChannel:
        kwargs: dict[str, Any] = {}
        debounce = DebounceConfig.model_validate(section, from_attributes=True)
        if cls.uses_shared_proxy:
            kwargs["network"] = self.config.network
        if cls.name == "websocket":
            from nanobot.channels.websocket.runtime import WebSocketConfig
            from nanobot.webui.gateway_services import build_gateway_services
            from nanobot.webui.settings_apply import SettingsApplyState

            if self._webui_apply_state is None:
                self._webui_apply_state = SettingsApplyState(None, self._apply_channel_settings)

            parsed = WebSocketConfig.model_validate(section)
            if self._webui_socket is not None and runtime_name in (None, "websocket"):
                host, port = self._webui_socket.getsockname()[:2]
                parsed = parsed.model_copy(update={"host": host, "port": port})
                section = parsed
                kwargs["listener_socket"] = self._webui_socket
            static_path = _default_webui_dist() if self._webui_static_dist else None
            workspace = Path(self.config.workspace_path)
            gateway = build_gateway_services(
                config=parsed,
                bus=self.bus,
                session_manager=self._session_manager,
                static_dist_path=static_path,
                workspace_path=workspace,
                default_restrict_to_workspace=self.config.tools.restrict_to_workspace,
                config_path=self._config_path,
                disabled_skills=set(self.config.agents.defaults.disabled_skills),
                runtime_model_name=self._webui_runtime_model_name,
                refresh_runtime_config=self._webui_refresh_runtime_config,
                apply_state=self._webui_apply_state,
                runtime_surface=self._webui_runtime_surface,
                runtime_capabilities_overrides=self._webui_runtime_capabilities,
                cron_service=self._cron_service,
                local_trigger_store=self._local_trigger_store,
                pending_automations_for_session=self._webui_pending_automations_for_session,
                channel_feature_action=self.apply_channel_feature_action,
                channel_runtime_status=self.get_status,
                mcp_runtime_snapshot=self._webui_mcp_runtime_snapshot,
                mcp_reload=self._webui_mcp_reload,
                mcp_apply_proxy=self._webui_mcp_apply_proxy,
                image_generation_reload=self._webui_image_generation_reload,
                skill_state_action=self._webui_skill_state_action,
                recovery_action=self._webui_recovery_action,
                request_gateway_stop=self._webui_request_gateway_stop,
                discard_session=self._webui_discard_session,
                subagent_service=self._webui_subagent_service,
                enqueue_if_idle=self._enqueue_if_idle,
                logger=logger,
            )
            kwargs["gateway"] = gateway
        channel = cls(section, self.bus, **kwargs)
        channel.bind_settings(self._settings_store)
        channel.input_buffer = self._input_buffer
        channel.debounce_ms = (
            debounce.debounce_ms if "debounce_ms" in debounce.model_fields_set else self.config.channels.debounce_ms
        )
        if runtime_name and runtime_name != channel.name:
            channel.name = runtime_name
        progress_default, tool_hints_default = channel.progress_transport_defaults() or (
            self.config.channels.send_progress,
            self.config.channels.send_tool_hints,
        )
        channel.send_progress = self._resolve_bool_override(
            section, "send_progress", progress_default,
        )
        channel.send_tool_hints = self._resolve_bool_override(
            section, "send_tool_hints", tool_hints_default,
        )
        channel.show_reasoning = self._resolve_bool_override(
            section, "show_reasoning", self.config.channels.show_reasoning,
        )
        # Retain adapter-validated legacy values (QQ already owned this option).
        notice_default = self._resolve_bool_override(
            channel.config, "show_compaction_notices", self.config.channels.show_compaction_notices,
        )
        channel.show_compaction_notices = self._resolve_bool_override(
            section, "show_compaction_notices", notice_default,
        )
        return channel

    def _init_channels(self) -> None:
        from nanobot.channels.registry import discover_plugins
        from nanobot.optional_features import ensure_enabled_channel_dependencies

        plugins = discover_plugins()
        default_sections: dict[str, Any] = {}
        activations: dict[str, tuple[Any, list[tuple[str, Any]]]] = {}
        enabled_names: set[str] = set()
        for name, plugin in plugins.items():
            section = self._channel_section(
                name,
                default_sections=default_sections,
                default_enabled=plugin.default_enabled,
            )
            if section is None:
                continue
            try:
                channel_setup_spec(name, plugin=plugin)
                specs = channel_instance_specs(plugin, section)
                runtime_specs = [
                    (channel_runtime_name(plugin, spec.instance_id), spec)
                    for spec in specs
                ]
            except Exception as exc:
                logger.warning("Could not inspect {} channel activation: {}", name, exc)
                continue
            if not runtime_specs:
                continue
            collisions = sorted(
                set(self._channel_runtime_specs)
                & {runtime_name for runtime_name, _spec in runtime_specs}
            )
            if collisions:
                logger.warning(
                    "{} channel runtime name(s) are already claimed: {}",
                    name,
                    ", ".join(collisions),
                )
                continue
            for runtime_name, spec in runtime_specs:
                self._channel_runtime_specs[runtime_name] = (name, spec.instance_id)
            activations[name] = (plugin, runtime_specs)
            enabled_names.add(name)

        dependency_errors = ensure_enabled_channel_dependencies(enabled_names, plugins)
        for name, error in dependency_errors.items():
            self._mark_channel_error(name, error)

        for name, (plugin, runtime_specs) in activations.items():
            if name in dependency_errors:
                continue
            try:
                cls = plugin.load_channel_class()
                built = [
                    (
                        runtime_name,
                        self._build_channel(
                            cls,
                            spec.config,
                            runtime_name=runtime_name,
                        ),
                    )
                    for runtime_name, spec in runtime_specs
                ]
                for runtime_name, channel in built:
                    self.channels[runtime_name] = channel
                    self._channel_owners[runtime_name] = name
                    logger.info("{} channel enabled as {}", cls.display_name, runtime_name)
            except Exception as exc:
                self._mark_channel_error(
                    name,
                    "Channel runtime could not be loaded. Check gateway logs.",
                )
                logger.warning("{} channel not available: {}", name, exc)

        self._validate_allow_from()

    def _mark_channel_error(self, owner: str, message: str) -> None:
        self._mark_runtime_error(
            (
                runtime_name
                for runtime_name, (runtime_owner, _instance_id)
                in self._channel_runtime_specs.items()
                if runtime_owner == owner
            ),
            message,
        )

    def _mark_runtime_error(self, runtime_names: Iterable[str], message: str) -> None:
        for runtime_name in runtime_names:
            self._channel_errors[runtime_name] = message

    def _validate_allow_from(self) -> None:
        for name, ch in self.channels.items():
            cfg = ch.config
            if isinstance(cfg, dict):
                config_data = cast(dict[str, Any], cfg)
                if "allow_from" in config_data:
                    allow = config_data.get("allow_from")
                else:
                    allow = config_data.get("allowFrom")
            else:
                allow = getattr(cfg, "allow_from", None)
            if allow is None:
                logger.info(
                    '"{}" has no allowFrom; unapproved users will receive a pairing code',
                    name,
                )

    def _should_send_progress(self, channel_name: str, *, tool_hint: bool = False) -> bool:
        ch = self.channels.get(channel_name)
        if ch is None:
            logger.debug("Progress check for unknown channel: {}", channel_name)
            return False
        return ch.send_tool_hints if tool_hint else ch.send_progress

    def _resolve_bool_override(self, section: Any, key: str, default: bool) -> bool:
        if isinstance(section, dict):
            section_data = cast(dict[str, Any], section)
            value = section_data.get(key)
            if value is None:
                camel = _BOOL_CAMEL_ALIASES.get(key)
                if camel:
                    value = section_data.get(camel)
            return value if isinstance(value, bool) else default
        value = getattr(section, key, None)
        return value if isinstance(value, bool) else default

    async def _start_channel(self, name: str, channel: BaseChannel) -> None:
        errors = getattr(self, "_channel_errors", None)
        if errors is None:
            errors = self._channel_errors = {}
        errors.pop(name, None)
        try:
            if name != "websocket":
                await self.bus.admission.wait_until_open()
            await channel.start()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            public_error = channel.start_error_message(exc)
            errors[name] = public_error or "Channel failed to start. Check gateway logs."
            if public_error:
                logger.error("Failed to start channel {}: {}", name, public_error)
            else:
                logger.exception("Failed to start channel {}", name)

    def _start_channel_task(self, name: str, channel: BaseChannel) -> asyncio.Task[None]:
        logger.info("Starting {} channel...", name)
        task = asyncio.create_task(self._start_channel(name, channel))
        self._channel_tasks[name] = task
        return task

    async def _stop_channel(self, name: str) -> bool:
        self._stopping_channels.add(name)
        try:
            await self._cancel_outbound(name)
            return await self._stop_channel_runtime(name)
        finally:
            self._input_buffer.discard_channel(name)
            self._stopping_channels.discard(name)

    async def _stop_channel_runtime(self, name: str) -> bool:
        channel = self.channels.get(name)
        if channel is None:
            self._channel_tasks.pop(name, None)
            return False

        task = self._channel_tasks.pop(name, None)
        try:
            await channel.stop()
            logger.info("Stopped {} channel", name)
        except asyncio.CancelledError:
            current_task = asyncio.current_task()
            if current_task is not None and current_task.cancelling():
                raise
            logger.debug("Channel {} stop task was already cancelled", name)
        except Exception:
            logger.exception("Error stopping {}", name)

        if task is not None and not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        return True

    async def apply_channel_feature_action(
        self,
        action: str,
        name: str,
        instance_id: str | None = None,
    ) -> dict[str, Any]:
        """Apply a WebUI channel enable/disable action without restarting the gateway.

        Returns a small transport-neutral result. ``handled=False`` means the
        optional feature is not a channel and should keep the default feature
        response semantics.
        """
        name = name.strip()
        instance_id = (instance_id or "").strip() or None
        if not name:
            return {"handled": False}

        from nanobot.channels.registry import discover_plugins

        plugin = discover_plugins({name}).get(name)
        if plugin is None:
            return {"handled": False}
        if "always_enabled" in plugin.capabilities:
            return {
                "handled": True,
                "ok": False,
                "requires_restart": True,
                "message": f"{plugin.display_name} is always enabled and is applied on restart.",
            }

        from nanobot.config.loader import load_config

        self.config = load_config(self._config_path)
        section = self._channel_section(name, default_enabled=plugin.default_enabled)
        channel_setup_spec(name, plugin=plugin)
        instance_id = resolve_channel_action_target(instance_id)

        if action == "disable":
            runtime_name = channel_runtime_name(plugin, instance_id)
            runtime_names = (
                [runtime_name]
                if self._channel_owners.get(runtime_name) == name
                else []
            )
            stopped = False
            for runtime_name in runtime_names:
                stopped = await self._stop_channel(runtime_name) or stopped
                self.channels.pop(runtime_name, None)
                self._channel_owners.pop(runtime_name, None)
            self._channel_runtime_specs.pop(runtime_name, None)
            self._channel_errors.pop(runtime_name, None)
            return {
                "handled": True,
                "ok": True,
                "requires_restart": False,
                "message": f"{name} channel stopped." if stopped else f"{name} channel disabled.",
            }

        if action != "enable":
            return {"handled": True, "ok": False, "requires_restart": True}

        specs = channel_instance_specs(plugin, section) if section is not None else []
        specs = [spec for spec in specs if spec.instance_id == instance_id]
        if not specs:
            return {
                "handled": True,
                "ok": False,
                "requires_restart": True,
                "message": f"{name} channel config was not enabled.",
            }

        runtime_specs = [
            (channel_runtime_name(plugin, spec.instance_id), spec)
            for spec in specs
        ]
        collisions = [
            runtime_name
            for runtime_name, _spec in runtime_specs
            if (
                runtime_name in self.channels
                and self._channel_owners.get(runtime_name) != name
            )
        ]
        if collisions:
            return {
                "handled": True,
                "ok": False,
                "requires_restart": True,
                "message": (
                    "Channel runtime name(s) already owned by another channel: "
                    + ", ".join(sorted(collisions))
                ),
            }
        for runtime_name, spec in runtime_specs:
            self._channel_runtime_specs[runtime_name] = (name, spec.instance_id)

        try:
            cls = plugin.load_channel_class()
        except Exception:
            self._mark_runtime_error(
                (runtime_name for runtime_name, _spec in runtime_specs),
                "Channel runtime could not be loaded. Check gateway logs.",
            )
            return {
                "handled": True,
                "ok": False,
                "requires_restart": False,
                "message": f"{name} channel could not be loaded. Check gateway logs.",
            }

        try:
            built = [
                (
                    runtime_name,
                    self._build_channel(
                        cls,
                        spec.config,
                        runtime_name=runtime_name,
                    ),
                )
                for runtime_name, spec in runtime_specs
            ]
        except Exception:
            self._mark_runtime_error(
                (runtime_name for runtime_name, _spec in runtime_specs),
                "Channel runtime could not be built. Check gateway logs.",
            )
            logger.exception("Failed to build {} channel after settings change", name)
            return {
                "handled": True,
                "ok": False,
                "requires_restart": False,
                "message": f"{name} channel could not be started. Check gateway logs.",
            }

        runtime_names_to_replace = {runtime_name for runtime_name, _channel in built}
        for runtime_name in sorted(runtime_names_to_replace):
            if runtime_name not in self.channels:
                continue
            await self._stop_channel(runtime_name)
            self.channels.pop(runtime_name, None)
            self._channel_owners.pop(runtime_name, None)

        for runtime_name, channel in built:
            self.channels[runtime_name] = channel
            self._channel_owners[runtime_name] = name
            self._channel_errors.pop(runtime_name, None)
            if self._started:
                self._start_channel_task(runtime_name, channel)
            logger.info("{} channel applied without restart", runtime_name)
        if self._started:
            await asyncio.sleep(0)
        failed = [
            runtime_name
            for runtime_name, _channel in built
            if runtime_name in self._channel_errors
        ]
        return {
            "handled": True,
            "ok": not failed,
            "requires_restart": False,
            "message": (
                f"{cls.display_name} channel failed to start. Check gateway logs."
                if failed
                else f"{cls.display_name} channel applied without restart."
            ),
        }

    async def start_all(self) -> None:
        """Start all channels and the outbound dispatcher."""
        if self._remove_delivery_check is None:
            self._remove_delivery_check = self.bus.admission.register_pending_work(
                lambda: self.has_pending_delivery or self._input_buffer.pending,
            )
        if not self.channels:
            logger.warning("No channels enabled")
            return

        self._started = True
        self._dispatch_task = asyncio.create_task(self._dispatch_outbound())

        tasks: list[asyncio.Task[None]] = []
        for name, channel in self.channels.items():
            tasks.append(self._start_channel_task(name, channel))

        self._notify_restart_done_if_needed()

        await asyncio.gather(*tasks, return_exceptions=True)

    def _notify_restart_done_if_needed(self) -> asyncio.Task[None] | None:
        notice = consume_restart_notice_from_env()
        if not notice:
            return None
        self._restart_notice_task = asyncio.create_task(self._send_restart_notice_when_started(notice))
        return self._restart_notice_task

    async def _send_restart_notice_when_started(
        self,
        notice: RestartNotice,
        *,
        timeout_s: float = _RESTART_NOTICE_START_TIMEOUT_S,
        poll_s: float = _RESTART_NOTICE_START_POLL_S,
    ) -> None:
        await self.bus.admission.wait_until_open()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        target = self.channels.get(notice.channel)
        if target is None:
            logger.warning("Restart notice target channel is not enabled: {}", notice.channel)
            return
        if not notice.should_notify_chat:
            return

        while not target.is_running:
            remaining = deadline - loop.time()
            if remaining <= 0:
                logger.warning(
                    "Restart notice target did not start: {}:{}",
                    notice.channel,
                    notice.chat_id,
                )
                return
            await asyncio.sleep(min(poll_s, remaining))

        await self._send_with_retry(
            target,
            command_result(
                notice.channel, notice.chat_id, "/restart", restart_completed_line(notice.started_at_raw),
                metadata=notice.metadata, notification_id=f"command-result:{uuid4().hex}",
            ),
            deadline=deadline,
        )

    async def stop_all(self) -> None:
        """Stop all channels and the dispatcher."""
        logger.info("Stopping all channels...")
        self._started = False

        if self._dispatch_task:
            self._dispatch_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._dispatch_task

        if self._restart_notice_task:
            self._restart_notice_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._restart_notice_task
            self._restart_notice_task = None

        for name in list(self.channels):
            await self._stop_channel(name)
        if self._remove_delivery_check is not None:
            self._remove_delivery_check()
            self._remove_delivery_check = None

    @staticmethod
    def _fingerprint_content(content: str) -> str:
        normalized = " ".join(content.split())
        return hashlib.sha1(normalized.encode("utf-8")).hexdigest() if normalized else ""

    def _remember_origin_reply_fingerprint(
        self,
        key: tuple[str, str, str],
        fingerprint: str,
    ) -> None:
        self._origin_reply_fingerprints[key] = fingerprint
        self._origin_reply_fingerprints.move_to_end(key)
        while len(self._origin_reply_fingerprints) > ORIGIN_REPLY_FINGERPRINTS_MAX_SIZE:
            self._origin_reply_fingerprints.popitem(last=False)

    def _should_suppress_outbound(self, msg: OutboundMessage) -> bool:
        metadata = msg.metadata or {}
        if isinstance(msg.event, ProgressEvent):
            return False
        fingerprint = self._fingerprint_content(msg.content)
        if not fingerprint:
            return False

        origin_message_id = metadata.get("origin_message_id")
        if isinstance(origin_message_id, str) and origin_message_id:
            key = (msg.channel, msg.chat_id, origin_message_id)
            if self._origin_reply_fingerprints.get(key) == fingerprint:
                self._origin_reply_fingerprints.move_to_end(key)
                return True
            self._remember_origin_reply_fingerprint(key, fingerprint)

        message_id = metadata.get("message_id")
        if isinstance(message_id, str) and message_id:
            key = (msg.channel, msg.chat_id, message_id)
            self._remember_origin_reply_fingerprint(key, fingerprint)

        return False

    def _prepare_outbound(self, msg: OutboundMessage) -> OutboundMessage:
        if isinstance(notice := msg.event, TurnFailureNotice) and msg.channel != "websocket":
            channel = self.channels.get(msg.channel)
            text = channel.format_turn_failure_notice(notice, msg) if channel else turn_failure_notice_text(notice)
            msg = replace(msg, content=text, event=None)
        if msg.delivery is not None:
            with self.bus.admission.activity():
                self._outbox.record(msg)
        return msg

    @property
    def has_pending_delivery(self) -> bool:
        """A synchronous idle check, including channel-owned transport queues.

        Read on the gateway event loop immediately before closing admission.
        This is delivery liveness, not proof that every channel writer stopped.
        """
        return bool(
            self.bus.outbound_size or self._outbound_pending or self._outbound_dispatching
            or self._outbound_tasks
            or (self._restart_notice_task is not None and not self._restart_notice_task.done())
            or any(channel.has_pending_delivery for channel in self.channels.values())
        )

    async def _cancel_outbound(self, channel: str | None = None) -> None:
        tasks = [task for task, key in self._outbound_tasks.items()
                 if channel is None or key[0] == channel]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _queue_outbound(self, channel: BaseChannel, msg: OutboundMessage) -> None:
        """Bound queued envelopes; preserve FIFO per destination, not across chats.

        Retry waits retain their destination tail and admission, not a send permit.
        Only an unscheduled tail still waiting to start can accept a bounded batch.
        Saturation pauses dispatch rather than creating unbounded tasks or dropping messages.
        """
        if msg.delivery_id in self._scheduled_deliveries:
            return
        if isinstance(msg.event, ProgressEvent) and msg.event.tool_events:
            msg = channel.prepare_tool_events(msg)
        await self._outbound_slots.acquire()
        if msg.channel in self._stopping_channels or self.channels.get(msg.channel) is not channel:
            self._outbound_slots.release()
            return
        key = (msg.channel, msg.chat_id)
        pending = self._outbound_batches.get(key)
        if (
            pending is not None
            and msg.delivery_id is None
            and msg.sent is None and pending[-1].sent is None
            and len(pending) < _OUTBOUND_BATCH_LIMIT
            and channel.can_batch_send(pending[-1], msg) is True
        ):
            pending.append(msg)
            return

        previous = self._outbound_tails.get(key)
        messages = [msg]
        if msg.delivery_id is not None:
            self._scheduled_deliveries.add(msg.delivery_id)
            self._outbound_batches.pop(key, None)
        else:
            self._outbound_batches[key] = messages

        async def send() -> None:
            if previous is not None:
                await asyncio.shield(asyncio.gather(previous, return_exceptions=True))
            if self._outbound_batches.get(key) is messages:
                self._outbound_batches.pop(key, None)
            batch = tuple(messages)
            if len(batch) > 1:
                async with self._outbound_sends:
                    # Partial delivery must never cause a blind replay of the batch.
                    await channel.send_batch(batch)
                return
            # Render once, in destination order, not on every transport retry.
            if is_reply(msg):
                batch = await channel.prepare_reply(
                    msg, workspace=self.config.workspace_path, media_dir=self._data_dir / "media",
                )
            for part in batch:
                if part.delivery_id is not None:
                    # Acquire before claiming: queued cancellation must remain pending.
                    async with self._outbound_sends:
                        await self._send_scheduled(channel, part)
                else:
                    await self._send_with_retry(channel, part)

        task = asyncio.create_task(send(), name=f"outbound-{msg.channel}-{msg.chat_id}")
        self._outbound_tasks[task] = key
        self._outbound_tails[key] = task

        def finished(done: asyncio.Task[None]) -> None:
            self._outbound_tasks.pop(done, None)
            if msg.delivery_id is not None:
                self._scheduled_deliveries.discard(msg.delivery_id)
            if self._outbound_tails.get(key) is done:
                self._outbound_tails.pop(key, None)
            if self._outbound_batches.get(key) is messages:
                self._outbound_batches.pop(key, None)
            for _ in messages:
                self._outbound_slots.release()
            if not done.cancelled() and (error := done.exception()) is not None:
                logger.error("Outbound delivery to {}:{} failed: {}", *key, error)

        task.add_done_callback(finished)

    async def _send_scheduled(self, channel: BaseChannel, msg: OutboundMessage) -> None:
        request = msg.delivery
        if request is not None and request.session_generation is not None and self._session_manager:
            session = await self._session_manager.state.read_header(request.session_key)
            if session is None or session.generation != request.session_generation:
                self._outbox.finish(msg, "failed", "session_replaced")
                return
            if msg.media:
                # An accepted local path can become a symlink during an outage.
                # Recheck the current source policy before the adapter opens it.
                scope = WorkspaceScopeResolver(
                    self.config.workspace_path, self.config.tools.restrict_to_workspace,
                ).for_turn(channel=request.session_key.split(":", 1)[0],
                           message_metadata={}, session_metadata=session.metadata)
                try:
                    for path in msg.media:
                        if not path.startswith(("http://", "https://")):
                            resolve_allowed_path(
                                path, workspace=scope.project_path,
                                allowed_root=scope.project_path if scope.restrict_to_workspace else None,
                                extra_allowed_roots=[self._data_dir / "media"],
                            )
                except (OSError, ValueError):
                    self._outbox.finish(msg, "failed", "attachment_access_denied")
                    return
        if not self._outbox.claim(msg):
            return
        try:
            await self._send_once(channel, msg)
        except ChannelNotReadyError:
            # The adapter guarantees that no part of the message was submitted.
            self._outbox.finish(msg, "pending", "channel_not_ready")
        except DeliveryRejectedError:
            self._outbox.finish(msg, "failed", "delivery_rejected")
        except asyncio.CancelledError:
            self._outbox.finish(msg, "unknown", "interrupted_send")
            raise
        except Exception as error:
            # A timeout can follow an accepted send, including a partial multi-part send.
            # Retrying the whole result here could deliver it twice.
            self._outbox.finish(msg, "unknown", type(error).__name__)
        else:
            self._outbox.finish(msg, "sent")

    async def _recover_scheduled(self) -> None:
        with self.bus.admission.activity():
            for msg in self._outbox.ready():
                channel = self.channels.get(msg.channel)
                if channel is None:
                    self._outbox.finish(msg, "failed", "channel_disabled")
                else:
                    await self._queue_outbound(channel, msg)

    async def _dispatch_outbound(self) -> None:
        try:
            await self.bus.admission.wait_until_open()
            await self._dispatch_outbound_loop()
        finally:
            await self._cancel_outbound()

    async def _dispatch_outbound_loop(self) -> None:
        logger.info("Outbound dispatcher started")

        # Buffer for messages that couldn't be processed during delta coalescing
        # (since asyncio.Queue doesn't support push_front)
        pending = self._outbound_pending
        next_recovery = 0.0

        while True:
            try:
                await self.bus.admission.wait_until_open()
                if time.monotonic() >= next_recovery:
                    next_recovery = time.monotonic() + RETRY_SECONDS
                    try:
                        await self._recover_scheduled()
                    except Exception:
                        logger.exception("Scheduled delivery recovery failed; check the instance delivery store")
                if pending:
                    msg = pending.pop(0)
                else:
                    # wait_for creates a child task: it can remove the last
                    # queued message before this dispatcher records ownership.
                    # Keep dequeue and the busy claim in the same task.
                    async with asyncio.timeout(1.0):
                        msg = await self.bus.consume_outbound()
                self._outbound_dispatching = True
                # Intake can close while an empty queue is awaited. Retain the
                # message, but do not start another transport write while paused.
                await self.bus.admission.wait_until_open()

                event = msg.event
                progress_event = event if isinstance(event, ProgressEvent) else None
                if progress_event and (
                    progress_event.reasoning_delta
                    or progress_event.reasoning_end
                    or progress_event.reasoning
                ):
                    # Reasoning rides its own plugin channel: only delivered
                    # when the destination channel opts in via ``show_reasoning``
                    # and overrides the streaming primitives. Channels without
                    # a low-emphasis UI affordance keep the base no-op and the
                    # content silently drops here.
                    channel = self.channels.get(msg.channel)
                    if channel is not None and channel.show_reasoning:
                        await self._queue_outbound(channel, msg)
                    continue

                if progress_event:
                    if progress_event.tool_hint and not self._should_send_progress(
                        msg.channel, tool_hint=True,
                    ):
                        continue
                    if not progress_event.tool_hint and not self._should_send_progress(
                        msg.channel, tool_hint=False,
                    ):
                        continue

                if isinstance(event, RetryWaitEvent):
                    continue

                if (
                    isinstance(event, RuntimeModelUpdatedEvent)
                    and msg.channel == "websocket"
                    and "websocket" not in self.channels
                ):
                    continue

                if isinstance(event, StreamDeltaEvent):
                    msg, extra_pending = self._coalesce_stream_deltas(msg)
                    pending.extend(extra_pending)
                    event = msg.event

                channel = self.channels.get(msg.channel)
                if channel:
                    # Duplicate suppression is scoped to a known source message
                    # so repeated content from separate turns is still delivered.
                    if (
                        not isinstance(
                            event,
                            StreamDeltaEvent | StreamEndEvent | StreamedResponseEvent,
                        )
                    ):
                        if msg.delivery_id is None and self._should_suppress_outbound(msg):
                            logger.info("Suppressing duplicate outbound message to {}:{}", msg.channel, msg.chat_id)
                            continue
                    await self._queue_outbound(channel, msg)
                else:
                    logger.warning("Unknown channel: {}", msg.channel)
                    if msg.delivery_id is not None:
                        self._outbox.finish(msg, "failed", "channel_disabled")

            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                break
            finally:
                self._outbound_dispatching = False

    @staticmethod
    async def _send_stream_event(
        channel: BaseChannel,
        msg: OutboundMessage,
        event: StreamDeltaEvent | StreamEndEvent,
    ) -> None:
        kwargs: dict[str, Any] = {
            "stream_id": event.stream_id,
            "stream_end": isinstance(event, StreamEndEvent),
            "resuming": event.resuming if isinstance(event, StreamEndEvent) else False,
        }
        if isinstance(event, StreamEndEvent) and event.merge_next:
            try:
                signature = inspect.signature(channel.send_delta)
                if (
                    "merge_next" in signature.parameters
                    or any(
                        parameter.kind is inspect.Parameter.VAR_KEYWORD
                        for parameter in signature.parameters.values()
                    )
                ):
                    kwargs["merge_next"] = True
            except (TypeError, ValueError):
                pass
        await channel.send_delta(
            msg.chat_id,
            msg.content,
            msg.metadata,
            **kwargs,
        )

    @staticmethod
    async def _send_once(channel: BaseChannel, msg: OutboundMessage) -> None:
        """Send one outbound message without retry policy."""
        event = msg.event
        if msg.channel == "websocket":
            # WebUI admits the whole envelope before projecting any frame or touching a buffer.
            await channel.send(msg)
        elif isinstance(event, ProgressEvent) and event.reasoning_end:
            await channel.send_reasoning_end(msg.chat_id, msg.metadata, stream_id=event.stream_id)
        elif isinstance(event, ProgressEvent) and event.reasoning_delta:
            await channel.send_reasoning_delta(msg.chat_id, msg.content, msg.metadata, stream_id=event.stream_id)
        elif isinstance(event, ProgressEvent) and event.reasoning:
            # BaseChannel translates one-shot reasoning to a single delta +
            # end pair so plugins only implement the streaming primitives.
            await channel.send_reasoning(msg)
        elif isinstance(event, ProgressEvent) and event.file_edit_events:
            await channel.send_file_edit_events(
                msg.chat_id,
                event.file_edit_events,
                msg.metadata,
            )
        elif isinstance(event, StreamDeltaEvent | StreamEndEvent):
            await ChannelManager._send_stream_event(channel, msg, event)
        elif isinstance(event, CommandResultEvent):
            if await channel.send_command_result(msg) != "queued":
                msg.confirm_sent()
        elif not isinstance(event, StreamedResponseEvent):
            await channel.send(msg)

    def _coalesce_stream_deltas(
        self, first_msg: OutboundMessage
    ) -> tuple[OutboundMessage, list[OutboundMessage]]:
        first_event = first_msg.event
        first_stream_id = first_event.stream_id if isinstance(first_event, StreamDeltaEvent) else None
        target_key = (first_msg.channel, first_msg.chat_id, first_stream_id)
        combined_content = first_msg.content
        final_event: StreamDeltaEvent | StreamEndEvent = (
            first_event
            if isinstance(first_event, StreamDeltaEvent)
            else StreamDeltaEvent(stream_id=first_stream_id)
        )
        non_matching: list[OutboundMessage] = []

        # A matching end event can carry the last text chunk. Leave the first
        # nonmatching message for the dispatcher to preserve delivery order.
        while True:
            try:
                next_msg = self.bus.outbound.get_nowait()
            except asyncio.QueueEmpty:
                break

            next_event = next_msg.event
            next_stream_id = (
                next_event.stream_id
                if isinstance(next_event, StreamDeltaEvent | StreamEndEvent)
                else None
            )
            same_target = (
                next_msg.channel,
                next_msg.chat_id,
                next_stream_id,
            ) == target_key
            is_delta = isinstance(next_event, StreamDeltaEvent)
            is_end = isinstance(next_event, StreamEndEvent)

            if (same_target and next_msg.metadata == first_msg.metadata
                    and next_msg.delivery == first_msg.delivery and (is_delta or (is_end and next_msg.content))):
                combined_content += next_msg.content
                if isinstance(next_event, StreamEndEvent):
                    final_event = StreamEndEvent(
                        stream_id=next_stream_id,
                        resuming=next_event.resuming,
                        merge_next=next_event.merge_next,
                    )
                    break
            else:
                non_matching.append(next_msg)
                break

        merged = replace_outbound_event(first_msg, final_event, content=combined_content)
        return merged, non_matching

    async def _send_with_retry(
        self,
        channel: BaseChannel,
        msg: OutboundMessage,
        *,
        deadline: float | None = None,
    ) -> None:
        max_attempts = max(self.config.channels.send_max_retries, 1)
        attempt = 0

        while True:
            try:
                async with asyncio.timeout_at(deadline):
                    await self._outbound_sends.acquire()
            except TimeoutError:
                logger.warning("Send to {} deadline expired waiting for a send slot", msg.channel)
                return
            try:
                try:
                    if deadline is not None and asyncio.get_running_loop().time() >= deadline:
                        logger.warning("Send to {} deadline expired before submission", msg.channel)
                        return
                    attempt += 1
                    # The deadline bounds admission, not an already-submitted send.
                    await self._send_once(channel, msg)
                finally:
                    self._outbound_sends.release()
                return
            except asyncio.CancelledError:
                raise  # Propagate cancellation for graceful shutdown
            except Exception as e:
                if isinstance(e, DeliveryRejectedError) or not channel.should_retry_send_error(e):
                    logger.error(
                        "Send to {} failed with a non-retryable {}: {}",
                        msg.channel,
                        type(e).__name__,
                        e,
                    )
                    return
                loop = asyncio.get_running_loop()
                exhausted = (
                    attempt >= max_attempts
                    if deadline is None
                    else loop.time() >= deadline
                )
                if exhausted:
                    logger.exception(
                        "Failed to send to {} after {} attempts",
                        msg.channel, attempt,
                    )
                    return
                base = _SEND_RETRY_DELAYS[min(attempt - 1, len(_SEND_RETRY_DELAYS) - 1)]
                delay = random.uniform(base / 2, base)
                if deadline is not None:
                    delay = min(delay, max(0.0, deadline - loop.time()))
                attempt_label = str(attempt)
                if deadline is None:
                    attempt_label = f"{attempt}/{max_attempts}"
                logger.warning(
                    "Send to {} failed (attempt {}): {}, retrying in {}s",
                    msg.channel, attempt_label, type(e).__name__, delay,
                )
                await asyncio.sleep(delay)

    def get_channel(self, name: str) -> BaseChannel | None:
        """Get a channel by name."""
        return self.channels.get(name)

    def get_status(self) -> dict[str, Any]:
        """Return actual runtime state, including enabled runtimes that failed."""
        owners = getattr(self, "_channel_owners", {})
        runtime_specs = dict(getattr(self, "_channel_runtime_specs", {}))
        for runtime_name in self.channels:
            runtime_specs.setdefault(
                runtime_name,
                (owners.get(runtime_name, runtime_name), "default"),
            )
        tasks = getattr(self, "_channel_tasks", {})
        errors = getattr(self, "_channel_errors", {})
        status: dict[str, Any] = {}
        for runtime_name, (owner, instance_id) in runtime_specs.items():
            channel = self.channels.get(runtime_name)
            task = tasks.get(runtime_name)
            error = errors.get(runtime_name)
            running = bool(channel and channel.is_running)
            if error:
                state = "failed"
            elif running:
                state = "running"
            elif task is not None and not task.done():
                state = "starting"
            else:
                state = "stopped"
            status[runtime_name] = {
                "enabled": True,
                "running": running,
                "state": state,
                "owner": owner,
                "instance_id": instance_id,
            }
            if error:
                status[runtime_name]["error"] = error
        return status

    @property
    def enabled_channels(self) -> list[str]:
        """Get list of enabled channel names."""
        return list(self.channels.keys())
