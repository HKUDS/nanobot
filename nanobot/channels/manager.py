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
from nanobot.channels.outbox import RETRY_SECONDS, DeliveryOutbox
from nanobot.channels.reply_images import is_reply
from nanobot.channels.turn_notices import turn_failure_notice_text
from nanobot.command.results import command_result
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import Config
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

_SEND_RETRY_DELAYS = (1, 2, 4)
_OUTBOUND_CONCURRENCY = 32
_OUTBOUND_PENDING_LIMIT = 256
_OUTBOUND_BATCH_LIMIT = 32
_RESTART_NOTICE_START_TIMEOUT_S = 30.0
_RESTART_NOTICE_START_POLL_S = 0.25
ORIGIN_REPLY_FINGERPRINTS_MAX_SIZE = 1000
_BOOL_CAMEL_ALIASES: dict[str, str] = {"send_progress": "sendProgress", "send_tool_hints": "sendToolHints",
    "show_reasoning": "showReasoning", "show_compaction_notices": "showCompactionNotices"}

class ChannelManager:
    def __init__(self, config: Config, bus: MessageBus, *, session_manager: "SessionManager | None" = None,
        settings_store: SettingsStore | None = None, cron_service: CronService | None = None,
        local_trigger_store: LocalTriggerStore | None = None, webui_runtime_model_name: Callable[[],
        str | None] | None = None, webui_refresh_runtime_config: Callable[[], None] | None = None,
        webui_apply_state: SettingsApplyState | None = None,
        webui_pending_automations_for_session: PendingAutomationLookup | None = None, webui_static_dist: bool = True,
        webui_socket: socket.socket | None = None, webui_runtime_surface: str = "browser",
        webui_runtime_capabilities: dict[str, Any] | None = None, webui_mcp_runtime_snapshot: Callable[[],
        MCPRuntimeSnapshot] | None = None, webui_mcp_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        webui_mcp_apply_proxy: Callable[[str, str], None] | None = None, webui_image_generation_reload: Callable[[],
        Awaitable[dict[str, Any]]] | None = None, webui_skill_state_action: Callable[[set[str]], None] | None = None,
        webui_request_gateway_stop: Callable[[], None] | None = None, webui_recovery_action: (Callable[[str, dict[str,
        Any]], Awaitable[dict[str, Any]]] | None) = None, webui_discard_session: Callable[[str],
        Awaitable[None]] | None = None, webui_subagent_service: SubagentService | None = None,
        enqueue_if_idle: EnqueueIfIdle | None = None, config_path: Path | None = None):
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
        self._init_channels()
        self._remove_delivery_check: Callable[[], None] | None = (
            self.bus.admission.register_pending_work(lambda: self.has_pending_delivery))

    def _apply_channel_settings(self, config: Config, paths: frozenset[str]) -> frozenset[str]:
        return self._settings_store.apply_config(config, paths & {"agents.defaults.tool_hint_max_length"})

    def _channel_section(self, name: str, *, default_enabled: bool,
        default_sections: dict[str, Any] | None = None) -> Any:
        if (section := getattr(self.config.channels, name, None)) is not None or not default_enabled:
            return section
        if default_sections is not None and name in default_sections:
            return default_sections[name]
        from nanobot.channels.registry import load_channel_plugin
        plugin = load_channel_plugin(name)
        default = channel_default_config(plugin) if plugin.default_enabled else None
        if default_sections is not None and default is not None:
            default_sections[name] = default
        return default

    def _build_channel(self, cls: type[BaseChannel], section: Any, *, runtime_name: str | None = None) -> BaseChannel:
        kwargs: dict[str, Any] = {"network": self.config.network} if cls.uses_shared_proxy else {}
        if cls.name == "websocket":
            from nanobot.channels.websocket.runtime import WebSocketConfig
            from nanobot.webui.gateway_services import build_gateway_services
            from nanobot.webui.settings_apply import SettingsApplyState
            if self._webui_apply_state is None:
                self._webui_apply_state = SettingsApplyState(None, self._apply_channel_settings)
            parsed = WebSocketConfig.model_validate(section)
            if self._webui_socket is not None and runtime_name in (None, "websocket"):
                host, port = self._webui_socket.getsockname()[:2]
                parsed = section = parsed.model_copy(update={"host": host, "port": port})
                kwargs["listener_socket"] = self._webui_socket
            static_path: Path | None = None
            if self._webui_static_dist:
                with suppress(ImportError):
                    import nanobot.web as web_pkg  # type: ignore[import-not-found]
                    cand = Path(web_pkg.__file__).resolve().parent / "dist"
                    static_path = cand if cand.is_dir() else None
            kwargs["gateway"] = build_gateway_services(config=parsed, bus=self.bus,
                session_manager=self._session_manager, static_dist_path=static_path,
                workspace_path=Path(self.config.workspace_path),
                default_restrict_to_workspace=self.config.tools.restrict_to_workspace, config_path=self._config_path,
                disabled_skills=set(self.config.agents.defaults.disabled_skills),
                runtime_model_name=self._webui_runtime_model_name,
                refresh_runtime_config=self._webui_refresh_runtime_config, apply_state=self._webui_apply_state,
                runtime_surface=self._webui_runtime_surface,
                runtime_capabilities_overrides=self._webui_runtime_capabilities, cron_service=self._cron_service,
                local_trigger_store=self._local_trigger_store,
                pending_automations_for_session=self._webui_pending_automations_for_session,
                channel_feature_action=self.apply_channel_feature_action, channel_runtime_status=self.get_status,
                mcp_runtime_snapshot=self._webui_mcp_runtime_snapshot, mcp_reload=self._webui_mcp_reload,
                mcp_apply_proxy=self._webui_mcp_apply_proxy,
                image_generation_reload=self._webui_image_generation_reload,
                skill_state_action=self._webui_skill_state_action, recovery_action=self._webui_recovery_action,
                request_gateway_stop=self._webui_request_gateway_stop, discard_session=self._webui_discard_session,
                subagent_service=self._webui_subagent_service, enqueue_if_idle=self._enqueue_if_idle, logger=logger)
        channel = cls(section, self.bus, **kwargs)
        channel.bind_settings(self._settings_store)
        if runtime_name and runtime_name != channel.name:
            channel.name = runtime_name
        progress_default, tool_hints_default = channel.progress_transport_defaults() or (
            self.config.channels.send_progress, self.config.channels.send_tool_hints)
        channel.send_progress = self._resolve_bool_override(section, "send_progress", progress_default)
        channel.send_tool_hints = self._resolve_bool_override(section, "send_tool_hints", tool_hints_default)
        channel.show_reasoning = self._resolve_bool_override(section, "show_reasoning", self.config.channels.show_reasoning)
        notice_default = self._resolve_bool_override(
            channel.config, "show_compaction_notices", self.config.channels.show_compaction_notices)
        channel.show_compaction_notices = self._resolve_bool_override(section, "show_compaction_notices", notice_default)
        return channel

    def _init_channels(self) -> None:
        from nanobot.channels.registry import discover_plugins
        from nanobot.optional_features import ensure_enabled_channel_dependencies
        plugins = discover_plugins()
        default_sections: dict[str, Any] = {}
        activations: dict[str, tuple[Any, list[tuple[str, Any]]]] = {}
        for name, plugin in plugins.items():
            if (section := self._channel_section(name, default_sections=default_sections, default_enabled=plugin.default_enabled)) is None:
                continue
            try:
                channel_setup_spec(name, plugin=plugin)
                runtime_specs = [(channel_runtime_name(plugin, s.instance_id), s)
                    for s in channel_instance_specs(plugin, section)]
            except Exception as exc:
                logger.warning("Could not inspect {} channel activation: {}", name, exc)
                continue
            if not runtime_specs:
                continue
            if collisions := sorted(set(self._channel_runtime_specs) & {rn for rn, _ in runtime_specs}):
                logger.warning("{} channel runtime name(s) are already claimed: {}", name, ", ".join(collisions))
                continue
            for rn, spec in runtime_specs:
                self._channel_runtime_specs[rn] = (name, spec.instance_id)
            activations[name] = (plugin, runtime_specs)
        dependency_errors = ensure_enabled_channel_dependencies(set(activations), plugins)
        for name, error in dependency_errors.items():
            self._mark_channel_error(name, error)
        for name, (plugin, runtime_specs) in activations.items():
            if name in dependency_errors:
                continue
            try:
                cls = plugin.load_channel_class()
                for rn, ch in [(rn, self._build_channel(cls, spec.config, runtime_name=rn)) for rn, spec in runtime_specs]:
                    self.channels[rn] = ch
                    self._channel_owners[rn] = name
                    logger.info("{} channel enabled as {}", cls.display_name, rn)
            except Exception as exc:
                self._mark_channel_error(name, "Channel runtime could not be loaded. Check gateway logs.")
                logger.warning("{} channel not available: {}", name, exc)
        self._validate_allow_from()

    def _mark_channel_error(self, owner: str, message: str) -> None:
        self._mark_runtime_error((rn for rn, (ro, _) in self._channel_runtime_specs.items() if ro == owner), message)

    def _mark_runtime_error(self, runtime_names: Iterable[str], message: str) -> None:
        for rn in runtime_names:
            self._channel_errors[rn] = message

    def _validate_allow_from(self) -> None:
        for name, ch in self.channels.items():
            cfg = ch.config
            allow = (cast(dict[str, Any], cfg).get("allow_from", cast(dict[str, Any], cfg).get("allowFrom"))
                if isinstance(cfg, dict) else getattr(cfg, "allow_from", None))
            if allow is None:
                logger.info('"{}" has no allowFrom; unapproved users will receive a pairing code', name)

    def _should_send_progress(self, channel_name: str, *, tool_hint: bool = False) -> bool:
        if (ch := self.channels.get(channel_name)) is None:
            logger.debug("Progress check for unknown channel: {}", channel_name)
            return False
        return ch.send_tool_hints if tool_hint else ch.send_progress

    def _resolve_bool_override(self, section: Any, key: str, default: bool) -> bool:
        if isinstance(section, dict):
            sd = cast(dict[str, Any], section)
            value = sd.get(key)
            if value is None and (camel := _BOOL_CAMEL_ALIASES.get(key)):
                value = sd.get(camel)
        else:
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
            if (channel := self.channels.get(name)) is None:
                self._channel_tasks.pop(name, None)
                return False
            task = self._channel_tasks.pop(name, None)
            try:
                await channel.stop()
                logger.info("Stopped {} channel", name)
            except asyncio.CancelledError:
                if (cur := asyncio.current_task()) is not None and cur.cancelling():
                    raise
                logger.debug("Channel {} stop task was already cancelled", name)
            except Exception:
                logger.exception("Error stopping {}", name)
            if task is not None and not task.done():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
            return True
        finally:
            self._stopping_channels.discard(name)

    async def apply_channel_feature_action(self, action: str, name: str, instance_id: str | None = None,
        ) -> dict[str, Any]:
        name = name.strip()
        instance_id = (instance_id or "").strip() or None
        if not name:
            return {"handled": False}
        from nanobot.channels.registry import discover_plugins
        if (plugin := discover_plugins({name}).get(name)) is None:
            return {"handled": False}
        if "always_enabled" in plugin.capabilities:
            return {"handled": True, "ok": False, "requires_restart": True,
                "message": f"{plugin.display_name} is always enabled and is applied on restart."}
        from nanobot.config.loader import load_config
        self.config = load_config(self._config_path)
        section = self._channel_section(name, default_enabled=plugin.default_enabled)
        channel_setup_spec(name, plugin=plugin)
        instance_id = resolve_channel_action_target(instance_id)
        if action == "disable":
            rn = channel_runtime_name(plugin, instance_id)
            stopped = False
            if self._channel_owners.get(rn) == name:
                stopped = await self._stop_channel(rn)
                self.channels.pop(rn, None)
                self._channel_owners.pop(rn, None)
            self._channel_runtime_specs.pop(rn, None)
            self._channel_errors.pop(rn, None)
            return {"handled": True, "ok": True, "requires_restart": False,
                "message": f"{name} channel stopped." if stopped else f"{name} channel disabled."}
        if action != "enable":
            return {"handled": True, "ok": False, "requires_restart": True}
        specs = [s for s in (channel_instance_specs(plugin, section) if section is not None else [])
            if s.instance_id == instance_id]
        if not specs:
            return {"handled": True, "ok": False, "requires_restart": True,
                "message": f"{name} channel config was not enabled."}
        runtime_specs = [(channel_runtime_name(plugin, s.instance_id), s) for s in specs]
        if collisions := [rn for rn, _ in runtime_specs if rn in self.channels and self._channel_owners.get(rn) != name]:
            return {"handled": True, "ok": False, "requires_restart": True,
                "message": "Channel runtime name(s) already owned by another channel: " + ", ".join(sorted(collisions))}
        for rn, spec in runtime_specs:
            self._channel_runtime_specs[rn] = (name, spec.instance_id)
        try:
            cls = plugin.load_channel_class()
        except Exception:
            self._mark_runtime_error((rn for rn, _ in runtime_specs), "Channel runtime could not be loaded. Check gateway logs.")
            return {"handled": True, "ok": False, "requires_restart": False,
                "message": f"{name} channel could not be loaded. Check gateway logs."}
        try:
            built = [(rn, self._build_channel(cls, spec.config, runtime_name=rn)) for rn, spec in runtime_specs]
        except Exception:
            self._mark_runtime_error((rn for rn, _ in runtime_specs), "Channel runtime could not be built. Check gateway logs.")
            logger.exception("Failed to build {} channel after settings change", name)
            return {"handled": True, "ok": False, "requires_restart": False,
                "message": f"{name} channel could not be started. Check gateway logs."}
        for rn in sorted(rn for rn, _ in built if rn in self.channels):
            await self._stop_channel(rn)
            self.channels.pop(rn, None)
            self._channel_owners.pop(rn, None)
        for rn, channel in built:
            self.channels[rn] = channel
            self._channel_owners[rn] = name
            self._channel_errors.pop(rn, None)
            if self._started:
                self._start_channel_task(rn, channel)
            logger.info("{} channel applied without restart", rn)
        if self._started:
            await asyncio.sleep(0)
        failed = [rn for rn, _ in built if rn in self._channel_errors]
        return {"handled": True, "ok": not failed, "requires_restart": False,
            "message": (f"{cls.display_name} channel failed to start. Check gateway logs." if failed else f"{cls.display_name} channel applied without restart.")}

    async def start_all(self) -> None:
        if self._remove_delivery_check is None:
            self._remove_delivery_check = self.bus.admission.register_pending_work(lambda: self.has_pending_delivery)
        if not self.channels:
            logger.warning("No channels enabled")
            return
        self._started = True
        self._dispatch_task = asyncio.create_task(self._dispatch_outbound())
        tasks = [self._start_channel_task(name, ch) for name, ch in self.channels.items()]
        self._notify_restart_done_if_needed()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _notify_restart_done_if_needed(self) -> asyncio.Task[None] | None:
        if not (notice := consume_restart_notice_from_env()):
            return None
        self._restart_notice_task = asyncio.create_task(self._send_restart_notice_when_started(notice))
        return self._restart_notice_task

    async def _send_restart_notice_when_started(self, notice: RestartNotice, *,
        timeout_s: float = _RESTART_NOTICE_START_TIMEOUT_S) -> None:
        await self.bus.admission.wait_until_open()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        if (target := self.channels.get(notice.channel)) is None:
            logger.warning("Restart notice target channel is not enabled: {}", notice.channel)
            return
        if not notice.should_notify_chat:
            return
        while not target.is_running:
            if (remaining := deadline - loop.time()) <= 0:
                logger.warning("Restart notice target did not start: {}:{}", notice.channel, notice.chat_id)
                return
            await asyncio.sleep(min(_RESTART_NOTICE_START_POLL_S, remaining))
        await self._send_with_retry(target, command_result(
            notice.channel, notice.chat_id, "/restart", restart_completed_line(notice.started_at_raw),
            metadata=notice.metadata, notification_id=f"command-result:{uuid4().hex}"), deadline=deadline)

    async def stop_all(self) -> None:
        logger.info("Stopping all channels...")
        self._started = False
        for task in (self._dispatch_task, self._restart_notice_task):
            if task:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        self._restart_notice_task = None
        for name in list(self.channels):
            await self._stop_channel(name)
        if self._remove_delivery_check is not None:
            self._remove_delivery_check()
            self._remove_delivery_check = None

    def _remember_origin_reply_fingerprint(self, key: tuple[str, str, str], fingerprint: str) -> None:
        self._origin_reply_fingerprints[key] = fingerprint
        self._origin_reply_fingerprints.move_to_end(key)
        while len(self._origin_reply_fingerprints) > ORIGIN_REPLY_FINGERPRINTS_MAX_SIZE:
            self._origin_reply_fingerprints.popitem(last=False)

    def _should_suppress_outbound(self, msg: OutboundMessage) -> bool:
        if isinstance(msg.event, ProgressEvent) or not (normalized := " ".join(msg.content.split())):
            return False
        fingerprint = hashlib.sha1(normalized.encode("utf-8")).hexdigest()
        metadata = msg.metadata or {}
        if isinstance(origin_id := metadata.get("origin_message_id"), str) and origin_id:
            key = (msg.channel, msg.chat_id, origin_id)
            if self._origin_reply_fingerprints.get(key) == fingerprint:
                self._origin_reply_fingerprints.move_to_end(key)
                return True
            self._remember_origin_reply_fingerprint(key, fingerprint)
        if isinstance(mid := metadata.get("message_id"), str) and mid:
            self._remember_origin_reply_fingerprint((msg.channel, msg.chat_id, mid), fingerprint)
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
        return bool(self.bus.outbound_size or self._outbound_pending or self._outbound_dispatching
            or self._outbound_tasks
            or (self._restart_notice_task is not None and not self._restart_notice_task.done())
            or any(channel.has_pending_delivery for channel in self.channels.values()))

    async def _cancel_outbound(self, channel: str | None = None) -> None:
        tasks = [task for task, key in self._outbound_tasks.items() if channel is None or key[0] == channel]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _queue_outbound(self, channel: BaseChannel, msg: OutboundMessage) -> None:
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
        if (pending is not None and msg.delivery_id is None and msg.sent is None and pending[-1].sent is None and len(pending) < _OUTBOUND_BATCH_LIMIT and channel.can_batch_send(pending[-1],
            msg) is True):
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
                    await channel.send_batch(batch)
                return
            if is_reply(msg):
                batch = await channel.prepare_reply(
                    msg, workspace=self.config.workspace_path, media_dir=self._data_dir / "media")
            for part in batch:
                if part.delivery_id is not None:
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
                scope = WorkspaceScopeResolver(self.config.workspace_path,
                    self.config.tools.restrict_to_workspace).for_turn(channel=request.session_key.split(":", 1)[0],
                    message_metadata={}, session_metadata=session.metadata)
                try:
                    for path in msg.media:
                        if not path.startswith(("http://", "https://")):
                            resolve_allowed_path(path, workspace=scope.project_path,
                                allowed_root=scope.project_path if scope.restrict_to_workspace else None,
                                extra_allowed_roots=[self._data_dir / "media"])
                except (OSError, ValueError):
                    self._outbox.finish(msg, "failed", "attachment_access_denied")
                    return
        if not self._outbox.claim(msg):
            return
        try:
            await self._send_once(channel, msg)
        except ChannelNotReadyError:
            self._outbox.finish(msg, "pending", "channel_not_ready")
        except DeliveryRejectedError:
            self._outbox.finish(msg, "failed", "delivery_rejected")
        except asyncio.CancelledError:
            self._outbox.finish(msg, "unknown", "interrupted_send")
            raise
        except Exception as error:
            self._outbox.finish(msg, "unknown", type(error).__name__)
        else:
            self._outbox.finish(msg, "sent")

    async def _recover_scheduled(self) -> None:
        with self.bus.admission.activity():
            for msg in self._outbox.ready():
                if (channel := self.channels.get(msg.channel)) is None:
                    self._outbox.finish(msg, "failed", "channel_disabled")
                else:
                    await self._queue_outbound(channel, msg)

    async def _dispatch_outbound(self) -> None:
        try:
            await self.bus.admission.wait_until_open()
            logger.info("Outbound dispatcher started")
            pending, next_recovery = self._outbound_pending, 0.0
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
                        # In Python 3.11 wait_for can dequeue in a child task, leaving a gap
                        # where the last message is neither queued nor counted as busy.
                        async with asyncio.timeout(1.0):
                            msg = await self.bus.consume_outbound()
                    self._outbound_dispatching = True
                    await self.bus.admission.wait_until_open()
                    event = msg.event
                    progress_event = event if isinstance(event, ProgressEvent) else None
                    if progress_event and (progress_event.reasoning_delta or progress_event.reasoning_end or progress_event.reasoning):
                        if (channel := self.channels.get(msg.channel)) is not None and channel.show_reasoning:
                            await self._queue_outbound(channel, msg)
                        continue
                    if progress_event and not self._should_send_progress(msg.channel, tool_hint=bool(progress_event.tool_hint)):
                        continue
                    if isinstance(event, RetryWaitEvent) or (
                        isinstance(event, RuntimeModelUpdatedEvent) and msg.channel == "websocket" and "websocket" not in self.channels):
                        continue
                    if isinstance(event, StreamDeltaEvent):
                        msg, extra_pending = self._coalesce_stream_deltas(msg)
                        pending.extend(extra_pending)
                        event = msg.event
                    if channel := self.channels.get(msg.channel):
                        if (not isinstance(event, StreamDeltaEvent | StreamEndEvent | StreamedResponseEvent)
                            and msg.delivery_id is None and self._should_suppress_outbound(msg)):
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
        finally:
            await self._cancel_outbound()

    @staticmethod
    async def _send_once(channel: BaseChannel, msg: OutboundMessage) -> None:
        event = msg.event
        if msg.channel == "websocket":
            await channel.send(msg)
        elif isinstance(event, ProgressEvent) and event.reasoning_end:
            await channel.send_reasoning_end(msg.chat_id, msg.metadata, stream_id=event.stream_id)
        elif isinstance(event, ProgressEvent) and event.reasoning_delta:
            await channel.send_reasoning_delta(msg.chat_id, msg.content, msg.metadata, stream_id=event.stream_id)
        elif isinstance(event, ProgressEvent) and event.reasoning:
            await channel.send_reasoning(msg)
        elif isinstance(event, ProgressEvent) and event.file_edit_events:
            await channel.send_file_edit_events(msg.chat_id, event.file_edit_events, msg.metadata)
        elif isinstance(event, StreamDeltaEvent | StreamEndEvent):
            is_end = isinstance(event, StreamEndEvent)
            kwargs: dict[str, Any] = {"stream_id": event.stream_id, "stream_end": is_end,
                "resuming": event.resuming if is_end else False}
            if is_end and event.merge_next:
                with suppress(TypeError, ValueError):
                    params = inspect.signature(channel.send_delta).parameters
                    if "merge_next" in params or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
                        kwargs["merge_next"] = True
            await channel.send_delta(msg.chat_id, msg.content, msg.metadata, **kwargs)
        elif isinstance(event, CommandResultEvent):
            if await channel.send_command_result(msg) != "queued":
                msg.confirm_sent()
        elif not isinstance(event, StreamedResponseEvent):
            await channel.send(msg)

    def _coalesce_stream_deltas(self, first_msg: OutboundMessage) -> tuple[OutboundMessage, list[OutboundMessage]]:
        first_event = cast(StreamDeltaEvent, first_msg.event)
        target_key = (first_msg.channel, first_msg.chat_id, first_event.stream_id)
        combined_content = first_msg.content
        final_event: StreamDeltaEvent | StreamEndEvent = first_event
        non_matching: list[OutboundMessage] = []
        while True:
            try:
                next_msg = self.bus.outbound.get_nowait()
            except asyncio.QueueEmpty:
                break
            next_event = next_msg.event
            next_stream_id = next_event.stream_id if isinstance(next_event, StreamDeltaEvent | StreamEndEvent) else None
            if ((next_msg.channel, next_msg.chat_id, next_stream_id) == target_key
                and next_msg.metadata == first_msg.metadata and next_msg.delivery == first_msg.delivery
                and (isinstance(next_event, StreamDeltaEvent) or (isinstance(next_event, StreamEndEvent) and next_msg.content))):
                combined_content += next_msg.content
                if isinstance(next_event, StreamEndEvent):
                    final_event = StreamEndEvent(stream_id=next_stream_id, resuming=next_event.resuming,
                        merge_next=next_event.merge_next)
                    break
            else:
                non_matching.append(next_msg)
                break
        return (replace_outbound_event(first_msg, final_event, content=combined_content), non_matching)

    async def _send_with_retry(self, channel: BaseChannel, msg: OutboundMessage, *,
        deadline: float | None = None) -> None:
        max_attempts, attempt = max(self.config.channels.send_max_retries, 1), 0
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
                    await self._send_once(channel, msg)
                finally:
                    self._outbound_sends.release()
                return
            except asyncio.CancelledError:
                raise
            except Exception as e:
                if isinstance(e, DeliveryRejectedError) or not channel.should_retry_send_error(e):
                    logger.error("Send to {} failed with a non-retryable {}: {}", msg.channel, type(e).__name__, e)
                    return
                loop = asyncio.get_running_loop()
                if attempt >= max_attempts if deadline is None else loop.time() >= deadline:
                    logger.exception("Failed to send to {} after {} attempts", msg.channel, attempt)
                    return
                base = _SEND_RETRY_DELAYS[min(attempt - 1, len(_SEND_RETRY_DELAYS) - 1)]
                delay = random.uniform(base / 2, base)
                if deadline is not None:
                    delay = min(delay, max(0.0, deadline - loop.time()))
                label = f"{attempt}/{max_attempts}" if deadline is None else str(attempt)
                logger.warning("Send to {} failed (attempt {}): {}, retrying in {}s", msg.channel, label, type(e).__name__, delay)
                await asyncio.sleep(delay)

    def get_channel(self, name: str) -> BaseChannel | None: return self.channels.get(name)

    def get_status(self) -> dict[str, Any]:
        owners = getattr(self, "_channel_owners", {})
        runtime_specs = dict(getattr(self, "_channel_runtime_specs", {}))
        for rn in self.channels:
            runtime_specs.setdefault(rn, (owners.get(rn, rn), "default"))
        tasks, errors = getattr(self, "_channel_tasks", {}), getattr(self, "_channel_errors", {})
        status: dict[str, Any] = {}
        for rn, (owner, instance_id) in runtime_specs.items():
            channel, task, error = self.channels.get(rn), tasks.get(rn), errors.get(rn)
            running = bool(channel and channel.is_running)
            state = ("failed" if error else "running" if running
                else "starting" if task is not None and not task.done() else "stopped")
            status[rn] = {"enabled": True, "running": running, "state": state, "owner": owner,
                "instance_id": instance_id, **({"error": error} if error else {})}
        return status

    @property
    def enabled_channels(self) -> list[str]: return list(self.channels.keys())
