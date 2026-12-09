import asyncio
import signal
from collections.abc import Callable, Iterable
from contextlib import ExitStack, suppress
from dataclasses import asdict, replace
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

import typer
from loguru import logger
from rich.console import Console

from nanobot import __logo__, __version__
from nanobot.agent.hook import AgentHook, AgentRunHookContext
from nanobot.agent.hooks import create_file_edit_activity_hook
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.image_generation import (
    register_image_generation_tool,
    reload_image_generation_tool,
)
from nanobot.agent.tools.mcp import MCPProvider
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.cli.dock import watch_gateway_icon
from nanobot.cli.runtime_config import _migrate_cron_store
from nanobot.cli.tty import ensure_interactive_tty_mode
from nanobot.cli.webui_support import (
    _gateway_health_bind_note,
    _gateway_health_ready,
    _gateway_health_url,
    _launch_browser,
    _prepare_webui_bundle_for_gateway,
    _print_foreground_port_conflict,
    _tcp_endpoint_reachable,
    _webui_browser_url,
    _webui_channel_enabled,
    _webui_config_dict,
    _webui_display_url,
    _webui_endpoint_reachable,
)
from nanobot.config.paths import get_data_dir, is_default_workspace
from nanobot.config.schema import Config
from nanobot.gateway.home_endpoints import HomeEndpoints, ListenerSpec, reserve_home_endpoints
from nanobot.gateway.runtime import GatewayHealthIdentity, GatewayInstance, GatewayRuntime
from nanobot.installation_lock import installation_access
from nanobot.security.network import is_loopback_host
from nanobot.session.keys import HEARTBEAT_SESSION_KEY
from nanobot.session.manager import SessionManager
from nanobot.utils.evaluator import evaluate_response, resolve_evaluator_prompt
from nanobot.utils.helpers import sync_workspace_templates
from nanobot.webui.build import BuildMode
from nanobot.webui.context_source_hook import create_context_source_hook
from nanobot.webui.dev import WebUIDevError, WebUIDevServer
from nanobot.webui.sidebar_state import ensure_webui_session_archives

if TYPE_CHECKING:
    from nanobot.update_profiles import ProfileReceipt
    from nanobot.update_restart import GatewayStartup

__all__ = ["_run_gateway"]

console = Console()


async def _deliver_to_channel(
    msg: OutboundMessage,
    *,
    bus: MessageBus,
    session_manager: SessionManager,
    record: bool = False,
    session_key: str | None = None,
    session_generation: str | None = None,
) -> None:
    metadata = dict(msg.metadata or {})
    record = record or bool(metadata.pop("_record_channel_delivery", False))
    raw_key = metadata.pop("_session_key", None)
    raw_generation = metadata.pop("_session_generation", None)
    expected_generation = (
        session_generation
        if session_generation is not None
        else raw_generation if isinstance(raw_generation, str) else None
    )
    key = session_key or (raw_key if isinstance(raw_key, str) else None)
    from nanobot.channels.delivery_router import SessionDeliveryRouter, TurnRoute
    from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY

    port = bus.delivery_port
    if msg.channel == "websocket":
        from nanobot.webui.session_identity import webui_display_session_key

        target_key = webui_display_session_key(msg.chat_id)
        key = key or target_key
        if isinstance(port, SessionDeliveryRouter):
            route = await port.admit_outbound_route(
                TurnRoute(msg.channel, msg.chat_id, metadata),
                key,
                expected_generation,
            )
        else:
            from nanobot.session.webui_turns import WebuiTurnRoutePolicy

            route = await WebuiTurnRoutePolicy(session_manager).admit(
                TurnRoute(msg.channel, msg.chat_id, metadata),
                key,
                expected_generation,
            )
        metadata = route.metadata
        if key == target_key and HISTORY_GENERATION_METADATA_KEY in metadata:
            expected_generation = cast(str, metadata[HISTORY_GENERATION_METADATA_KEY])
    else:
        if key is None:
            key = f"{msg.channel}:{msg.chat_id}"
        if isinstance(port, SessionDeliveryRouter):
            route = await port.admit_outbound_route(
                TurnRoute(msg.channel, msg.chat_id, metadata),
                key,
                expected_generation,
            )
            metadata = route.metadata
    if metadata != (msg.metadata or {}):
        msg = replace(msg, metadata=metadata)
    if record and msg.channel != "cli" and msg.content.strip():
        if expected_generation is None:
            # Cross-target sends admit their target before recording; subsequent
            # deletion or reset must still revoke this delivery's generation.
            target = await session_manager.state.get_header(key)
            expected_generation = target.generation
        extra: dict[str, Any] = {"_channel_delivery": True}
        if msg.media:
            extra["media"] = list(msg.media)
        await session_manager.state.record_delivery(
            key, msg.content, extra, expected_generation=expected_generation,
        )
    await bus.publish_outbound(msg)


class _MCPReadinessHook(AgentHook):
    """Retry application-owned MCP connections before the runner reads tools."""

    def __init__(self, provider: MCPProvider) -> None:
        super().__init__()
        self._provider = provider

    async def before_run(self, context: AgentRunHookContext) -> None:
        await self._provider.connect()


def _http_endpoint_responding(url: str, *, timeout_s: float = 0.25) -> bool:
    import urllib.error
    import urllib.request

    try:
        with urllib.request.urlopen(url, timeout=timeout_s):
            return True
    except urllib.error.HTTPError:
        return True
    except (OSError, urllib.error.URLError, TimeoutError, ValueError):
        return False


async def _watch_webui_dev_server(
    server: WebUIDevServer,
    shutdown_event: asyncio.Event,
    *,
    poll_interval_s: float = 0.2,
) -> None:
    while not shutdown_event.is_set():
        await asyncio.sleep(poll_interval_s)
        if shutdown_event.is_set():
            return
        server.ensure_running()


def _signal_name(signum: int) -> str:
    with suppress(ValueError):
        return signal.Signals(signum).name
    return f"signal {signum}"


def _install_gateway_shutdown_handlers(
    loop: asyncio.AbstractEventLoop,
    shutdown_event: asyncio.Event,
    tasks: list[asyncio.Task[Any]],
    print_status: Callable[[str], None],
) -> Callable[[], None]:
    loop_signals: list[int] = []
    previous_handlers: list[tuple[int, Any]] = []
    shutdown_requested = False

    def request_shutdown(signum: int) -> None:
        nonlocal shutdown_requested
        sig_name = _signal_name(signum)
        if shutdown_requested:
            logger.warning("Forcing gateway shutdown after repeated {}", sig_name)
            for task in tasks:
                if not task.done():
                    task.cancel()
            return
        shutdown_requested = True
        logger.info("Gateway shutdown requested by {}", sig_name)
        print_status("\nShutting down... Press Ctrl+C again to force.")
        shutdown_event.set()

    shutdown_signals = [signal.SIGINT, signal.SIGTERM]
    if sigbreak := getattr(signal, "SIGBREAK", None):
        shutdown_signals.append(sigbreak)

    for signum in shutdown_signals:
        try:
            loop.add_signal_handler(signum, request_shutdown, signum)
        except (NotImplementedError, RuntimeError, ValueError):
            try:
                previous = signal.getsignal(signum)
                signal.signal(signum, lambda sig, _frame: request_shutdown(sig))
            except (RuntimeError, ValueError):
                logger.debug("Could not install gateway handler for {}", _signal_name(signum))
                continue
            previous_handlers.append((signum, previous))
        else:
            loop_signals.append(signum)

    def restore() -> None:
        for signum in loop_signals:
            with suppress(NotImplementedError, RuntimeError, ValueError):
                loop.remove_signal_handler(signum)
        for signum, handler in previous_handlers:
            with suppress(RuntimeError, ValueError):
                signal.signal(signum, handler)

    return restore


def _advance_dream_cursor_if_behind(memory: Any) -> None:
    latest = memory.get_latest_cursor()
    if memory.get_last_dream_cursor() < latest:
        memory.set_last_dream_cursor(latest)


_HEARTBEAT_PREAMBLE = (
    "[Your response will be delivered directly to the user's messaging app. "
    "Output ONLY the final user-facing message. Never reference internal "
    "files (HEARTBEAT.md, AWARENESS.md, etc.), your instructions, or your "
    "decision process. If nothing needs reporting, respond with just "
    "'All clear.' and nothing else.]\n\n"
)


def _heartbeat_has_active_tasks(content: str) -> bool:
    in_comment = False
    in_active_section: bool = False
    for line in content.splitlines():
        stripped = line.strip()
        if in_comment:
            if "-->" in stripped:
                in_comment = False
            continue
        if not stripped or stripped.startswith("#"):
            if stripped.startswith("##") and not stripped.startswith("###"):
                heading = stripped.lstrip("#").strip().lower()
                in_active_section = heading.startswith("active tasks")
            continue
        if stripped.startswith("<!--"):
            if "-->" not in stripped[4:]:
                in_comment = True
            continue
        if in_active_section is False:
            continue
        return True
    return False


def _pick_heartbeat_target_from_sessions(
    *,
    enabled_channels: Iterable[str],
    sessions: Iterable[dict[str, Any]],
    archived_keys: Iterable[str],
    resolve_session_route: Callable[[str], tuple[str, str, dict[str, Any]] | None] | None = None,
) -> tuple[str, str, str, dict[str, Any]]:
    enabled = set(enabled_channels)
    archived = set(archived_keys)
    for item in sessions:
        key = item.get("key") or ""
        if not key or key in archived:
            continue
        if resolve_session_route is not None:
            resolved = resolve_session_route(key)
            if resolved is not None:
                channel, chat_id, metadata = resolved
                if channel and channel != "cli" and channel in enabled and chat_id:
                    return key, channel, chat_id, dict(metadata)
        if ":" not in key:
            continue
        channel, chat_id = key.split(":", 1)
        if channel in {"cli", "system"}:
            continue
        if channel in enabled and chat_id:
            return key, channel, chat_id, {}
    return "cli:direct", "cli", "direct", {}


_GATEWAY_HEALTH_MAX_CONNECTIONS = 64
_GATEWAY_HEALTH_READ_TIMEOUT_SECONDS = 2.0


def _print_gateway_health_endpoint(host: str, port: int) -> None:
    console.print(
        f"[green]✓[/green] Health endpoint: {_gateway_health_url(host, port)}"
        f"{_gateway_health_bind_note(host)}"
    )
    if is_loopback_host(host):
        return

    console.print(
        "[yellow]Warning: the unauthenticated health endpoint is listening beyond loopback "
        "and may be reachable from other devices. "
        f"Keep port {port} private or protect it with a firewall or reverse proxy.[/yellow]"
    )


def _gateway_readiness_payload(channels: Any, *, require_websocket: bool = False) -> tuple[bool, dict[str, object]]:
    channel_status: dict[str, Any] = {}
    get_status = getattr(channels, "get_status", None)
    if callable(get_status):
        try:
            raw_status = get_status()
            if isinstance(raw_status, dict):
                channel_status = cast(dict[str, Any], raw_status)
        except Exception:
            logger.exception("Gateway readiness could not read channel status")

    websocket = channel_status.get("websocket")
    websocket_required = require_websocket or websocket is not None or "websocket" in getattr(
        channels,
        "enabled_channels",
        (),
    )
    if not websocket_required:
        websocket_state = "disabled"
        ready = True
    elif isinstance(websocket, dict):
        websocket_status = cast(dict[str, Any], websocket)
        ready = websocket_status.get("running") is True
        state = websocket_status.get("state")
        websocket_state = str(state) if isinstance(state, str) else "unavailable"
    else:
        ready = False
        websocket_state = "unavailable"

    return ready, {
        "status": "ok" if ready else "degraded",
        "process": "alive",
        "ready": ready,
        "websocket": websocket_state,
    }


async def _close_gateway_runtime(
    agent: AgentLoop,
    mcp_provider: MCPProvider,
    channels: Any,
    tasks: list[asyncio.Task[Any]],
    runtime_tasks: asyncio.Future[list[Any]] | None,
    *,
    task_wait_timeout: float = 15.0,
    close_timeout: float = 15.0,
) -> None:
    """Cancel runtime tasks, then deterministically close application resources.

    Order matters: runtime tasks (including the agent loop and any in-flight
    turn) are cancelled and awaited -- bounded -- before the loop-owned resources
    and the application-owned MCP provider are torn down. The final close is
    bounded and idempotent, so it also covers a cancelled or incomplete loop
    cleanup without leaving subprocess transports alive past ``loop.close()``.
    """
    # Some SDKs swallow task cancellation while attempting to reconnect.
    # Close channel transports before waiting for their runners to exit.
    await channels.stop_all()
    for task in tasks:
        if not task.done():
            task.cancel()
    if tasks:
        # Bounded: a coroutine that swallows cancellation (e.g. an SDK reconnect
        # loop) must not hold the stop open until systemd's timeout kills the
        # cgroup. Anything still pending is abandoned and closed underneath.
        _done, pending = await asyncio.wait(tasks, timeout=task_wait_timeout)
        # A task can swallow the first cancellation while unwinding. Re-cancel
        # timed-out tasks so an agent loop stuck draining background work reaches
        # its resource-cleanup phase before the explicit final close below.
        for task in pending:
            task.cancel()
    if runtime_tasks is not None and not runtime_tasks.done():
        runtime_tasks.cancel()
    for label, close in (
        ("agent", agent.aclose),
        ("MCP provider", mcp_provider.aclose),
    ):
        try:
            await asyncio.wait_for(close(), timeout=close_timeout)
        except BaseException as exc:  # noqa: BLE001 - shutdown must proceed
            logger.warning("Gateway shutdown: {} cleanup incomplete: {}", label, exc)
    # Retrieving an already-finished gather prevents noisy unhandled exceptions,
    # but never wait for it here: its children were bounded individually above.
    if runtime_tasks is not None and runtime_tasks.done():
        with suppress(asyncio.CancelledError, Exception):
            await runtime_tasks


def _run_gateway(
    config: Config,
    *,
    port: int | None = None,
    webui_port: int | None = None,
    verbose: bool = False,
    open_browser_url: str | None = None,
    open_browser_ready_url: str | None = None,
    webui_static_dist: bool = True,
    webui_bundle_mode: BuildMode = "warn",
    webui_runtime_surface: str = "browser",
    webui_runtime_capabilities: dict[str, Any] | None = None,
    health_server_enabled: bool = True,
    unconfigured_provider_error: str | None = None,
    webui_dev_server: WebUIDevServer | None = None,
    gateway_instance: GatewayInstance | None = None,
    update_startup: "GatewayStartup | None" = None,
) -> None:
    from nanobot.config.loader import get_config_path
    from nanobot.update_profiles import record_gateway_profile

    auto_gateway_port = port is None
    port = port if port is not None else config.gateway.port
    instance = gateway_instance or GatewayInstance.resolve(config_path=get_config_path())
    gateway_runtime = GatewayRuntime(paths=instance.paths)
    with installation_access(allow_incomplete=update_startup is not None), ExitStack() as sockets:
        if update_startup is not None:
            update_startup.validate_installation()
        endpoints = None
        if instance.home is not None:
            from nanobot.channels.websocket.runtime import WebSocketConfig

            ws = WebSocketConfig.model_validate(getattr(config.channels, "websocket", None) or {})
            webui = (ListenerSpec(ws.host, webui_port if webui_port is not None else ws.port, pinned=webui_port is not None)
                     if ws.enabled and not ws.unix_socket_path else None)
            health = (ListenerSpec(config.gateway.host, port, pinned=not auto_gateway_port)
                      if health_server_enabled else None)
            try:
                endpoints = sockets.enter_context(reserve_home_endpoints(health=health, webui=webui))
            except OSError as exc:
                console.print(f"Gateway listener bind failed: {exc}", style="red", markup=False)
                raise typer.Exit(1) from exc
            if endpoints.health is not None:
                port = int(endpoints.health.getsockname()[1])
        options = instance.start_options(port=port, verbose=verbose, auto_gateway_port=auto_gateway_port,
                                         webui_port=webui_port)
        with (
            gateway_runtime.foreground_instance(options),
            record_gateway_profile(instance, gateway_runtime, data_dir=get_data_dir(),
                                   workspace=config.workspace_path, port=port, verbose=verbose,
                                   grant=update_startup.grant if update_startup else None,
                                   cooperative_stop=True) as profile,
        ):
            if update_startup is not None:
                update_startup.validate_profile(profile)
            _run_claimed_gateway(
                config, port=port, gateway_instance=instance, gateway_runtime=gateway_runtime,
                endpoints=endpoints,
                health_identity=profile.health_identity, update_startup=update_startup,
                update_profile=profile,
                open_browser_url=open_browser_url, open_browser_ready_url=open_browser_ready_url,
                webui_static_dist=webui_static_dist, webui_bundle_mode=webui_bundle_mode,
                webui_runtime_surface=webui_runtime_surface,
                webui_runtime_capabilities=webui_runtime_capabilities,
                health_server_enabled=health_server_enabled,
                unconfigured_provider_error=unconfigured_provider_error,
                webui_dev_server=webui_dev_server,
            )


def _run_claimed_gateway(
    config: Config,
    *,
    port: int,
    gateway_instance: GatewayInstance,
    gateway_runtime: GatewayRuntime,
    health_identity: GatewayHealthIdentity,
    open_browser_url: str | None,
    open_browser_ready_url: str | None,
    webui_static_dist: bool,
    webui_bundle_mode: BuildMode,
    webui_runtime_surface: str,
    webui_runtime_capabilities: dict[str, Any] | None,
    health_server_enabled: bool,
    unconfigured_provider_error: str | None,
    webui_dev_server: WebUIDevServer | None,
    update_startup: "GatewayStartup | None" = None,
    update_profile: "ProfileReceipt | None" = None,
    endpoints: HomeEndpoints | None = None,
) -> None:
    from nanobot.agent.model_presets import load_model_preset_catalog
    from nanobot.agent.tools.message import MessageTool
    from nanobot.bus.queue import MessageBus
    from nanobot.channels.delivery_router import (
        CliDeliveryPolicy,
        DefaultChannelDeliveryPolicy,
        SessionDeliveryRouter,
    )
    from nanobot.channels.manager import ChannelManager
    from nanobot.channels.registry import make_reply_format_resolver
    from nanobot.channels.route_store import SessionRouteStore
    from nanobot.config.watcher import watch_config_file
    from nanobot.cron.bound_runner import run_bound_cron_job
    from nanobot.cron.service import CronJobSkippedError, CronService
    from nanobot.cron.session_turns import is_bound_cron_job
    from nanobot.cron.types import CronJob, CronRunResult
    from nanobot.gateway.archive_maintenance import maintain_archives
    from nanobot.gateway.idle_vocabulary import watch_idle_vocabulary
    from nanobot.llm_usage import record_llm_call
    from nanobot.llm_usage.context import llm_usage_source
    from nanobot.prompt_assembly import build_context_builder
    from nanobot.providers.factory import (
        ProviderSnapshot,
        build_provider_snapshot,
        build_unconfigured_provider_snapshot,
        load_provider_snapshot,
    )
    from nanobot.providers.fallback_provider import FallbackProvider
    from nanobot.session.manager import SessionManager
    from nanobot.session.webui_turns import (
        WebuiTurnCoordinator,
        WebuiTurnRoutePolicy,
        build_webui_fallback_model_observer,
    )
    from nanobot.triggers.local_runner import run_local_trigger_queue
    from nanobot.triggers.local_store import LocalTriggerStore
    from nanobot.webui.recovery import RecoveryCoordinator

    health_socket = endpoints.health if endpoints else None
    webui_socket = endpoints.webui if endpoints else None
    health_host = health_socket.getsockname()[0] if health_socket else config.gateway.host
    advertised_webui = None
    published_webui_endpoint: tuple[str, int] | None = None
    if webui_socket is not None:
        ws_host, ws_port = webui_socket.getsockname()[:2]
        advertised_webui = (ws_host, ws_port, health_identity)
        webui_url = _webui_browser_url(config, host=ws_host, port=ws_port)
        console.print(f"WebUI: {_webui_display_url(webui_url)}", style="cyan", markup=False)
        if open_browser_url:
            open_browser_url = webui_url
            open_browser_ready_url = _webui_display_url(webui_url)
    else:
        webui_url = _webui_browser_url(config)
        if _webui_channel_enabled(config):
            ws_cfg = _webui_config_dict(config)
            if not str(ws_cfg.get("unixSocketPath") or "").strip():
                published_webui_endpoint = (
                    str(ws_cfg.get("host") or "127.0.0.1"),
                    int(ws_cfg.get("port") or 8765),
                )
    if endpoints is None and health_server_enabled and _tcp_endpoint_reachable(health_host, port):
        webui_port_taken = _webui_channel_enabled(config) and _webui_endpoint_reachable(webui_url)
        _print_foreground_port_conflict(
            webui_url=webui_url,
            gateway_host=config.gateway.host,
            gateway_port=port,
            webui_port_taken=webui_port_taken,
            gateway_port_taken=True,
            existing_nanobot_gateway=_gateway_health_ready(health_host, port),
        )
        raise typer.Exit(1)
    if endpoints is None and _webui_channel_enabled(config) and _webui_endpoint_reachable(webui_url):
        _print_foreground_port_conflict(
            webui_url=webui_url,
            gateway_host=config.gateway.host,
            gateway_port=port,
            webui_port_taken=True,
            gateway_port_taken=False,
            existing_nanobot_gateway=False,
        )
        raise typer.Exit(1)

    console.print(f"{__logo__} Starting nanobot gateway version {__version__} on port {port}...")
    _prepare_webui_bundle_for_gateway(
        config,
        mode=webui_bundle_mode,
        webui_static_dist=webui_static_dist,
    )
    sync_workspace_templates(config.workspace_path)
    bus = MessageBus()
    fallback_model_observer = build_webui_fallback_model_observer(bus)

    def _observe_provider(snapshot: ProviderSnapshot) -> ProviderSnapshot:
        snapshot.provider.set_llm_call_observer(record_llm_call)
        if isinstance(snapshot.provider, FallbackProvider):
            snapshot.provider.set_fallback_model_observer(fallback_model_observer)
        return snapshot

    def _load_gateway_provider_snapshot(
        *args: Any,
        **kwargs: Any,
    ) -> ProviderSnapshot:
        try:
            return _observe_provider(load_provider_snapshot(*args, **kwargs))
        except ValueError as exc:
            if unconfigured_provider_error is None:
                raise
            return _observe_provider(build_unconfigured_provider_snapshot(config, str(exc)))

    if unconfigured_provider_error is not None:
        provider_snapshot = _observe_provider(
            build_unconfigured_provider_snapshot(config, unconfigured_provider_error)
        )
    else:
        try:
            provider_snapshot = _observe_provider(build_provider_snapshot(config))
        except ValueError as exc:
            console.print(f"[red]Error: {exc}[/red]")
            raise typer.Exit(1) from exc
    session_manager = SessionManager(config.workspace_path)

    # Use the same runtime identity for foreground and managed gateway processes.
    from nanobot.gateway.runtime import (
        GatewayClientLease,
        monitor_gateway_clients,
    )

    config_path = str(gateway_instance.config_path)

    # Preserve existing single-workspace installs, but keep custom workspaces clean.
    if is_default_workspace(config.workspace_path):
        _migrate_cron_store(config)

    cron_store_path = config.workspace_path / "cron" / "jobs.json"
    cron = CronService(cron_store_path, admission=bus.admission)
    trigger_store = LocalTriggerStore(config.workspace_path, gateway_workspace=gateway_instance.workspace)

    delivery_data_dir = (
        config.runtime_data_dir
        or Path(config_path).expanduser().resolve(strict=False).parent
    )
    route_store = SessionRouteStore(delivery_data_dir / "delivery" / "routes.sqlite3")
    webui_route_policy = WebuiTurnRoutePolicy(session_manager)
    delivery_router = SessionDeliveryRouter(
        bus,
        route_store=route_store,
        policies=[
            webui_route_policy,
            CliDeliveryPolicy(),
            DefaultChannelDeliveryPolicy(),
        ],
        legacy_session_metadata=getattr(session_manager.state, "peek_metadata", None),
        reply_format_for=make_reply_format_resolver(),
    )

    tools = ToolRegistry()
    register_image_generation_tool(config, tools, workspace=config.workspace_path)
    mcp_provider = MCPProvider.from_config(config, tools)

    recovery = RecoveryCoordinator(
        sessions=session_manager,
        bus=bus,
    )

    from nanobot.goal.assembly import install_goal

    agent = AgentLoop.from_config(
        config, bus,
        provider=provider_snapshot,
        cron_service=cron,
        session_manager=session_manager,
        provider_snapshot_loader=_load_gateway_provider_snapshot,
        preset_catalog_loader=load_model_preset_catalog,
        local_trigger_store=trigger_store,
        hooks=[_MCPReadinessHook(mcp_provider)],
        hook_factories=[create_file_edit_activity_hook, create_context_source_hook],
        tool_registry=tools,
        context_builder=build_context_builder(config),
        recovery_admission=recovery,
        builtin_assembly=install_goal,
    )

    webui_turn_coordinator = WebuiTurnCoordinator(
        bus=bus,
        sessions=session_manager,
        recovery=recovery,
    )
    deliver_to_channel = partial(
        _deliver_to_channel,
        bus=bus,
        session_manager=session_manager,
    )

    message_tool = agent.tools.get("message")
    if isinstance(message_tool, MessageTool):
        message_tool.set_send_callback(deliver_to_channel)

    async def on_cron_job(job: CronJob) -> str | CronRunResult | None:
        async def _silent(*_args: Any, **_kwargs: Any) -> None:
            pass

        # Dream is an internal job — run directly, not through the agent loop.
        if job.name == "dream":
            from nanobot.agent.dream import run_dream

            result = await run_dream(agent, commit_prefix="dream: periodic memory consolidation")
            if result.error:
                logger.warning("Dream did not complete ({})", result.error)
            elif not result.had_input:
                logger.info("Dream: nothing to process")
            else:
                logger.info("Dream completed the pending history range")
            if result.commit_sha:
                logger.info("Dream commit: {}", result.commit_sha)
            return None

        if job.name == "heartbeat":
            heartbeat_file = config.workspace_path / "HEARTBEAT.md"
            try:
                content = heartbeat_file.read_text(encoding="utf-8")
            except OSError:
                logger.debug("Heartbeat: HEARTBEAT.md missing")
                return None
            if not _heartbeat_has_active_tasks(content):
                logger.debug("Heartbeat: HEARTBEAT.md has no active tasks")
                return None

            delivery_key, channel, chat_id, delivery_metadata = await _pick_heartbeat_target()
            if channel == "cli":
                return None
            delivery_session = await session_manager.state.read_header(delivery_key)
            if delivery_session is None:
                return None
            delivery_generation = delivery_session.generation

            prompt = (
                _HEARTBEAT_PREAMBLE
                + f"You are executing periodic heartbeat tasks. Read the active tasks below, perform each one, and report what you did:\n\n{content}"
            )

            # Internal check: funnel all output through the post-run gate so the
            # turn can't deliver directly via the message tool and skip it.
            suppress_token = None
            if isinstance(message_tool, MessageTool):
                suppress_token = message_tool.set_suppress_delivery(True)
            try:
                await mcp_provider.connect()
                resp = await agent.process_direct(
                    prompt,
                    session_key=HEARTBEAT_SESSION_KEY,
                    channel=channel,
                    chat_id=chat_id,
                    on_progress=_silent,
                )
            finally:
                if isinstance(message_tool, MessageTool) and suppress_token is not None:
                    message_tool.reset_suppress_delivery(suppress_token)

            if resp is not None and isinstance(resp.event, TurnFailureNotice):
                return CronRunResult(
                    run_id=f"{job.id}:{uuid4().hex}", response="",
                    error=resp.event.failure_error_kind or resp.event.failure_kind,
                )
            if not resp or not resp.content:
                return

            response = resp.content

            evaluator_prompt = resolve_evaluator_prompt(config.workspace_path)

            # Fail closed: stay silent on evaluator failure instead of notifying.
            with llm_usage_source("cron"):
                should_notify = await evaluate_response(
                    response=response,
                    task_context=prompt,
                    provider=agent.provider,
                    model=agent.model,
                    evaluator_prompt=evaluator_prompt,
                    default_notify=False,
                )

            if should_notify:
                logger.info("Heartbeat: completed, delivering response")
                await deliver_to_channel(
                    OutboundMessage(
                        channel=channel,
                        chat_id=chat_id,
                        content=response,
                        metadata=dict(delivery_metadata),
                    ),
                    record=True,
                    session_key=delivery_key,
                    session_generation=delivery_generation,
                )
            else:
                logger.info("Heartbeat: silenced by post-run evaluation")
            return response

        if is_bound_cron_job(
            job,
            has_session_route=lambda key: delivery_router.resolve_session_target(key) is not None,
        ):
            return await run_bound_cron_job(
                job,
                agent=agent,
                cron=cron,
                delivery_port=delivery_router,
            )

        reason = "unbound agent cron job must be recreated from a chat session"
        logger.warning(
            "Cron: skipped unbound agent job '{}' ({}): {}",
            job.name,
            job.id,
            reason,
        )
        raise CronJobSkippedError(reason)

    cron.on_job = on_cron_job

    def _webui_runtime_model_name() -> str | None:
        return agent.model.strip() or None

    def _webui_refresh_runtime_config() -> None:
        agent.refresh_runtime_config()

    def _webui_skill_state_action(disabled_skills: set[str]) -> None:
        config.agents.defaults.disabled_skills = sorted(disabled_skills)
        agent.context.skills.disabled_skills = set(disabled_skills)
        agent.subagents.disabled_skills = set(disabled_skills)

    async def _webui_image_generation_reload() -> dict[str, Any]:
        return await reload_image_generation_tool(
            config_path=Path(config_path),
            workspace=agent.workspace,
            registry=tools,
        )

    from nanobot.agent.web_runtime import apply_web_fields
    from nanobot.config.loader import load_config
    from nanobot.webui.settings_apply import SettingsApplyState

    load_saved_config = partial(load_config, Path(config_path))
    apply_state = SettingsApplyState(
        load_saved_config(), agent.settings_store.apply_config,
        partial(apply_web_fields, active=config, registry=tools, config_path=Path(config_path)),
    )
    shutdown_event = asyncio.Event()
    channels = ChannelManager(
        config,
        bus,
        session_manager=session_manager,
        cron_service=cron,
        local_trigger_store=trigger_store,
        webui_runtime_model_name=_webui_runtime_model_name,
        webui_refresh_runtime_config=_webui_refresh_runtime_config,
        settings_store=agent.settings_store,
        webui_apply_state=apply_state,
        webui_pending_automations_for_session=agent.pending_automations_for_session,
        webui_static_dist=webui_static_dist,
        webui_socket=webui_socket,
        webui_runtime_surface=webui_runtime_surface,
        webui_runtime_capabilities=webui_runtime_capabilities,
        webui_mcp_runtime_snapshot=mcp_provider.runtime_snapshot,
        webui_mcp_reload=mcp_provider.reload,
        webui_mcp_apply_proxy=mcp_provider.apply_proxy,
        webui_image_generation_reload=_webui_image_generation_reload,
        webui_skill_state_action=_webui_skill_state_action,
        webui_recovery_action=recovery.handle_action,
        webui_request_gateway_stop=shutdown_event.set,
        webui_subagent_manager=agent.subagents,
        webui_discard_session=agent.discard_session,
        enqueue_if_idle=agent.enqueue_if_idle,
        config_path=Path(config_path),
    )

    async def _config_file_changed() -> None:
        agent.invalidate_runtime_config()
        try:
            await apply_state.file_changed(load_saved_config, _webui_image_generation_reload)
        except Exception:
            # An editor may leave an invalid or incomplete file. Keep the running
            # configuration and the watcher so the next valid save can recover.
            logger.exception("Could not apply the changed gateway configuration")

    async def _pick_heartbeat_target() -> tuple[str, str, str, dict[str, Any]]:
        archived_keys = await ensure_webui_session_archives(session_manager.state)
        return _pick_heartbeat_target_from_sessions(
            enabled_channels=channels.enabled_channels,
            sessions=await session_manager.state.list_sessions(),
            archived_keys=archived_keys,
            resolve_session_route=delivery_router.resolve_session_target,
        )

    if channels.enabled_channels:
        console.print(f"[green]✓[/green] Channels enabled: {', '.join(channels.enabled_channels)}")
    else:
        console.print("[yellow]Warning: No channels enabled[/yellow]")

    hb_cfg = config.gateway.heartbeat
    if hb_cfg.enabled:
        console.print(f"[green]✓[/green] Heartbeat: every {hb_cfg.interval_s}s")
    else:
        console.print("[yellow]✗[/yellow] Heartbeat: disabled")

    async def _health_server(host: str, health_port: int) -> None:
        import json as _json

        connection_slots = asyncio.Semaphore(_GATEWAY_HEALTH_MAX_CONNECTIONS)
        binding_home = gateway_instance.home if update_startup is None else None

        async def handle(
            reader: asyncio.StreamReader,
            writer: asyncio.StreamWriter,
        ) -> None:
            if connection_slots.locked():
                writer.close()
                return

            async with connection_slots:
                try:
                    data = await asyncio.wait_for(
                        reader.read(4096),
                        timeout=_GATEWAY_HEALTH_READ_TIMEOUT_SECONDS,
                    )
                    request_line = data.split(b"\r\n", 1)[0].decode(
                        "utf-8", errors="replace",
                    )
                    method, path = "", ""
                    parts = request_line.split(" ")
                    if len(parts) >= 2:
                        method, path = parts[0], parts[1]

                    if method == "GET" and path == "/health":
                        ready, payload = _gateway_readiness_payload(channels, require_websocket=webui_socket is not None)
                        if binding_home is not None:
                            ready = False
                            payload.update(ready=False, status="degraded")
                        payload["runtime"] = asdict(health_identity)
                        payload["maintenance"] = bus.admission.paused
                        body = _json.dumps(payload)
                        status = "200 OK" if ready else "503 Service Unavailable"
                        content_type = "application/json"
                    else:
                        body = "Not Found"
                        status = "404 Not Found"
                        content_type = "text/plain"

                    resp = (
                        f"HTTP/1.0 {status}\r\n"
                        f"Content-Type: {content_type}\r\n"
                        f"Content-Length: {len(body)}\r\n"
                        "Connection: close\r\n"
                        f"\r\n{body}"
                    )
                    writer.write(resp.encode())
                    await writer.drain()
                except (asyncio.TimeoutError, ConnectionError):
                    pass
                finally:
                    writer.close()

        server = (await asyncio.start_server(handle, sock=health_socket) if health_socket is not None
                  else await asyncio.start_server(handle, host, health_port))
        _print_gateway_health_endpoint(host, health_port)
        async with server:
            # A PID claim (or even a reserved port) isn't a successful launch.
            # Publish before reporting ready, even when nobody polls /health.
            if binding_home is not None:
                from nanobot.config.selectors import remember_home_selectors

                while not _gateway_readiness_payload(channels, require_websocket=webui_socket is not None)[0]:
                    await asyncio.sleep(0.1)
                remember_home_selectors(binding_home, gateway_instance.config_path, gateway_instance.workspace)
                binding_home = None
            await server.serve_forever()
    from nanobot.cron.types import CronJob, CronPayload, CronSchedule
    dream_cfg = config.agents.defaults.dream
    if dream_cfg.enabled:
        cron.register_system_job(CronJob(
            id="dream",
            name="dream",
            schedule=dream_cfg.build_schedule(config.agents.defaults.timezone),
            payload=CronPayload(kind="system_event"),
        ))
        console.print(f"[green]✓[/green] Dream: {dream_cfg.describe_schedule()}")
    else:
        console.print("[yellow]○[/yellow] Dream: disabled")
        # Cursor repair must not depend on a healthy cron store.
        _advance_dream_cursor_if_behind(agent.context.memory)
        cron.remove_system_job("dream")

    if hb_cfg.enabled:
        cron.register_system_job(CronJob(
            id="heartbeat",
            name="heartbeat",
            schedule=CronSchedule(
                kind="every",
                every_ms=hb_cfg.interval_s * 1000,
                tz=config.agents.defaults.timezone,
            ),
            payload=CronPayload(kind="system_event"),
        ))
    else:
        cron.remove_system_job("heartbeat")

    cron_status = cron.status()
    cron_job_count = cast(int, cron_status["jobs"])
    if cron_job_count > 0:
        console.print(f"[green]✓[/green] Cron: {cron_job_count} scheduled jobs")

    async def _open_browser_when_ready() -> None:
        if not open_browser_url:
            return
        from urllib.parse import urlparse

        # Channels start asynchronously. When the caller supplies a backend
        # readiness route, wait for an actual HTTP response rather than probing
        # the WebSocket listener with an incomplete TCP connection.
        if open_browser_ready_url:
            for _ in range(40):
                if await asyncio.to_thread(
                    _http_endpoint_responding,
                    open_browser_ready_url,
                ):
                    break
                await asyncio.sleep(0.1)

        parsed = urlparse(open_browser_url)
        target_host = parsed.hostname or config.gateway.host or "127.0.0.1"
        target_port = parsed.port or port
        for _ in range(40):
            try:
                _reader, writer = await asyncio.open_connection(
                    target_host,
                    target_port,
                )
                writer.close()
                with suppress(Exception):
                    await writer.wait_closed()
                break
            except OSError:
                await asyncio.sleep(0.1)
        display_url = _webui_display_url(open_browser_url)
        try:
            if _launch_browser(open_browser_url):
                console.print(f"[green]✓[/green] Opened browser at {display_url}")
            else:
                console.print(f"[yellow]Could not open browser; visit {display_url}[/yellow]")
        except Exception as e:
            console.print(f"[yellow]Could not open browser ({e}); visit {display_url}[/yellow]")

    async def run() -> None:
        startup_gate = ExitStack()
        desktop_activated = asyncio.Event()
        tasks: list[asyncio.Task[Any]] = []
        shutdown_task: asyncio.Task[Any] | None = None
        runtime_tasks: asyncio.Future[list[Any]] | None = None
        ensure_interactive_tty_mode()
        restore_shutdown_handlers = _install_gateway_shutdown_handlers(
            asyncio.get_running_loop(),
            shutdown_event,
            tasks,
            console.print,
        )
        try:
            if _webui_channel_enabled(config):
                from nanobot.webui.mcp import register_nanobot_op_tools

                register_nanobot_op_tools(tools, session_manager, bus)
            await agent.subagents.recover_interrupted()
            # Re-read once on first admission to close the watcher subscription window.
            agent.runtime_resolver.invalidate()
            # Recovery must finish before WebSocket and other channels begin
            # accepting new input.  That makes a new user message reliably
            # supersede an old recoverable turn instead of racing its queue.
            await recovery.scan()
            if update_startup is not None:
                # Recovery may reconstruct queued work, but no consumer or
                # external listener has started. Keep that work parked too.
                startup_gate.enter_context(bus.admission.pause_before_start())
            await cron.start()
            async def _run_agent() -> None:
                try:
                    await bus.admission.wait_until_open()
                    await mcp_provider.connect()
                    await agent.run()
                finally:
                    await mcp_provider.aclose()

            async def _monitor_local_clients() -> None:
                orphaned = await monitor_gateway_clients(
                    GatewayClientLease(gateway_runtime, kind="gateway-monitor"),
                    shutdown_event,
                )
                if orphaned:
                    logger.info("Last local client disappeared; stopping on-demand gateway")

            tasks.extend([
                asyncio.create_task(
                    gateway_runtime.wait_for_shutdown_request(shutdown_event),
                    name="nanobot-gateway-stop-request",
                ),
                asyncio.create_task(
                    watch_config_file(
                        Path(config_path),
                        _config_file_changed,
                    ),
                    name="nanobot-config-watcher",
                ),
                asyncio.create_task(_run_agent(), name="nanobot-agent-loop"),
                asyncio.create_task(watch_idle_vocabulary(
                    bus, lambda: agent.settings_store.current.session_ttl_minutes, agent.maintenance,
                ), name="nanobot-idle-vocabulary"),
                asyncio.create_task(maintain_archives(
                    session_manager.state, bus.admission, agent.maintenance,
                ), name="nanobot-archive-maintenance"),
                asyncio.create_task(channels.start_all(), name="nanobot-channels"),
                asyncio.create_task(
                    run_local_trigger_queue(
                        store=trigger_store,
                        submit_turn=agent.submit_automation_turn,
                        is_channel_enabled=lambda name: channels.get_channel(name) is not None,
                        admission=bus.admission,
                        delivery_port=delivery_router,
                    ),
                    name="nanobot-local-triggers",
                ),
                asyncio.create_task(
                    _monitor_local_clients(),
                    name="nanobot-gateway-client-monitor",
                ),
            ])
            if update_startup is not None:
                async def activate(startup: "GatewayStartup") -> None:
                    await startup.wait_for_activation(health_identity)
                    startup_gate.close()
                    desktop_activated.set()

                tasks.append(asyncio.create_task(activate(update_startup), name="nanobot-update-activation"))
            else:
                desktop_activated.set()
            if _webui_channel_enabled(config):
                tasks.append(asyncio.create_task(
                    watch_gateway_icon(webui_url, instance=gateway_instance.paths.state_path,
                                       activated=desktop_activated),
                    name="nanobot-dock",
                ))
            if update_profile is not None:
                from nanobot.update_stop import watch_gateway_stop

                tasks.append(asyncio.create_task(
                    watch_gateway_stop(update_profile, agent.maintenance, shutdown_event, startup_gate),
                    name="nanobot-update-stop",
                ))
            if health_server_enabled:
                tasks.append(asyncio.create_task(
                    _health_server(health_host, port),
                    name="nanobot-health-server",
                ))
            if open_browser_url:
                tasks.append(asyncio.create_task(
                    _open_browser_when_ready(),
                    name="nanobot-open-browser",
                ))
            if webui_dev_server is not None:
                tasks.append(asyncio.create_task(
                    _watch_webui_dev_server(webui_dev_server, shutdown_event),
                    name="nanobot-webui-dev-server",
                ))
            runtime_tasks = asyncio.gather(*tasks)
            shutdown_task = asyncio.create_task(
                shutdown_event.wait(),
                name="nanobot-gateway-shutdown",
            )
            done, _pending = await asyncio.wait(
                {runtime_tasks, shutdown_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if runtime_tasks in done:
                await runtime_tasks
            else:
                runtime_tasks.cancel()
        except KeyboardInterrupt:
            console.print("\nShutting down...")
        except WebUIDevError:
            raise
        except Exception:
            import traceback

            console.print("\n[red]Error: Gateway crashed unexpectedly[/red]")
            console.print(traceback.format_exc())
            raise typer.Exit(1)
        finally:
            try:
                if shutdown_task and not shutdown_task.done():
                    shutdown_task.cancel()
                    with suppress(asyncio.CancelledError):
                        await shutdown_task
                cron.stop()
                # A gateway exit interrupts ownership of active turns; it is
                # not the same as the user stopping a turn.  Keep checkpoints
                # so the next gateway can offer an explicit Continue action.
                agent.preserve_inflight_turns_on_shutdown()
                agent.stop()
                # Cancel runtime tasks first, then deterministically close
                # exec/MCP resources while the event loop is still alive.
                await _close_gateway_runtime(
                    agent,
                    mcp_provider,
                    channels,
                    tasks,
                    runtime_tasks,
                )
                await bus.drain()
            finally:
                # On a failed/aborted startup, keep intake closed until all
                # runtime consumers have been cancelled and cleanup finished.
                startup_gate.close()
                restore_shutdown_handlers()

    with route_store, delivery_router.connected(), webui_turn_coordinator.connected():
        if health_server_enabled:
            gateway_runtime.publish_health_host(
                health_host,
                webui=advertised_webui,
                webui_endpoint=published_webui_endpoint,
            )
        asyncio.run(run())
