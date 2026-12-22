import hashlib
import importlib
import sys
from contextlib import ExitStack
from pathlib import Path
from typing import TYPE_CHECKING, Any

import typer
from rich.console import Console

from nanobot.cli.dock import dock_icon, request_gateway_icon
from nanobot.cli.runtime_config import resolve_launch_selectors
from nanobot.cli.tty import ensure_interactive_tty_mode
from nanobot.cli.webui_support import (
    _attach_to_background_gateway,
    _gateway_health_ready,
    _open_webui_browser,
    _prepare_webui_bundle_for_gateway,
    _print_foreground_port_conflict,
    _print_webui_ready,
    _ready_home_webui,
    _release_stops_gateway,
    _resolve_webui_config_path,
    _start_gateway_log_cursor,
    _tcp_endpoint_reachable,
    _wait_for_webui,
    _webui_browser_url,
    _webui_build_mode_for_interactive,
    _webui_endpoint_reachable,
    home_setup_lock,
    prepare_local_gateway_profile,
)

if TYPE_CHECKING:
    from nanobot.webui.dev import WebUIDevServer

console = Console()

_LAZY_DEPENDENCIES = {
    "WebUIDevError": ("nanobot.webui.dev", "WebUIDevError"),
    "WebUIDevServer": ("nanobot.webui.dev", "WebUIDevServer"),
    "run_webui_dev_server": ("nanobot.webui.dev", "run_webui_dev_server"),
    "sync_workspace_templates": ("nanobot.utils.helpers", "sync_workspace_templates"),
    "webui_dev_browser_url": ("nanobot.webui.dev", "webui_dev_browser_url"),
    "webui_dev_proxy_target": ("nanobot.webui.dev", "webui_dev_proxy_target"),
}


def __getattr__(name: str) -> Any:
    dependency = _LAZY_DEPENDENCIES.get(name)
    if dependency is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    module_name, attribute = dependency
    value = getattr(importlib.import_module(module_name), attribute)
    globals()[name] = value
    return value


def _lazy_dependency(name: str) -> Any:
    if name in globals():
        return globals()[name]
    return __getattr__(name)


def _wait_with_existing_foreground_gateway(
    gateway_host: str,
    gateway_port: int,
    dev_server: "WebUIDevServer",
) -> None:
    import time

    try:
        while True:
            dev_server.ensure_running()
            if not _gateway_health_ready(gateway_host, gateway_port):
                break
            time.sleep(0.5)
    except KeyboardInterrupt:
        console.print("\n[yellow]Stopping the WebUI dev server.[/yellow]")


def webui(
    ctx: typer.Context,
    port: int | None = typer.Option(None, "--port", "-p", min=1, max=65535, help="Require this WebUI port"),
    gateway_port: int | None = typer.Option(
        None,
        "--gateway-port",
        min=1, max=65535, help="Require this gateway health port",
    ),
    workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
    background: bool = typer.Option(
        False,
        "--background",
        help="Deprecated; use `nanobot gateway --background`",
    ),
    dev: bool = typer.Option(
        False,
        "--dev",
        help="Run the Vite development server with live frontend updates",
    ),
    dev_port: int = typer.Option(5173, "--dev-port", min=1, max=65535, help="Vite development port (with --dev)"),
    no_open: bool = typer.Option(False, "--no-open", help="Do not open a browser"),
    no_dock: bool = typer.Option(False, "--no-dock", help="Do not show the macOS Dock icon"),
    detach: bool = typer.Option(False, "--detach", help="Keep the gateway running and return to the terminal"),
    yes: bool = typer.Option(
        False,
        "--yes",
        "-y",
        help="Apply safe local WebUI defaults without prompting",
    ),
) -> None:
    """Prepare the local WebUI, start the gateway, and open the browser workbench."""
    from nanobot.gateway import (
        GatewayClientLease,
        GatewayInstance,
        GatewayRuntime,
    )
    from nanobot.installation_receipt import RECEIPT_NAME, managed_extras

    receipt = Path(sys.prefix) / RECEIPT_NAME
    if receipt.exists() and not dev:
        managed_extras(str(Path(sys.prefix).resolve()), hashlib.sha256(receipt.read_bytes()).hexdigest())
        detach = True
    if detach and dev:
        raise typer.BadParameter("--detach cannot keep a Vite development server alive")

    ensure_interactive_tty_mode()
    config_path = _resolve_webui_config_path(config)
    if background:
        import shlex

        from nanobot.config.home import get_selected_home_path

        home = get_selected_home_path()
        if home is not None:
            command = ["nanobot", "--home", str(home), "gateway", "--background"]
            open_command = ["nanobot", "--home", str(home), "webui"]
            if config is not None and config_path != home / "config.json":
                command.extend(["--config", str(config_path)])
            if workspace:
                command.extend(
                    ["--workspace", str(Path(workspace).expanduser().resolve(strict=False))]
                )
        else:
            command = ["nanobot", "gateway", "--background", "--config", str(config_path)]
            open_command = ["nanobot", "webui", "--config", str(config_path)]
            if workspace:
                command.extend(
                    ["--workspace", str(Path(workspace).expanduser().resolve(strict=False))]
                )
        console.print(
            "[red]`nanobot webui --background` no longer owns gateway lifecycle.[/red]"
        )
        console.print("Start the persistent gateway explicitly, then open the WebUI:")
        console.print("  [cyan]" + shlex.join(command) + "[/cyan]", soft_wrap=True)
        console.print("  [cyan]" + shlex.join(open_command) + "[/cyan]", soft_wrap=True)
        raise typer.Exit(1)

    instance = GatewayInstance.resolve(config_path=config_path, workspace=workspace)
    runtime = GatewayRuntime(paths=instance.paths)
    setup_lock = None
    active = None

    def check_requested_ports(webui_port: int | None, health_port: int | None) -> None:
        if ((port is not None and webui_port != port)
                or (gateway_port is not None and health_port != gateway_port)):
            raise typer.BadParameter("This home is running on different ports. Stop its gateway first.")

    if instance.home is not None:
        setup_lock = home_setup_lock(runtime)
        setup_lock.acquire()
        ctx.call_on_close(setup_lock.release)
        status = runtime.status()
        if status.running:
            active = status
            if status.webui_port is not None:
                check_requested_ports(status.webui_port, status.port)
        live = (active.config_path, active.workspace) if active else None
        config, workspace = resolve_launch_selectors(config, workspace, live=live)
        config_path = _resolve_webui_config_path(config)
        instance = GatewayInstance.resolve(config_path=config_path, workspace=workspace)

    prepared = prepare_local_gateway_profile(
        config_path,
        workspace=workspace,
        home=instance.home,
        port=port,
        persist_workspace=workspace is not None and instance.home is None,
        yes=yes,
        confirm_create_message="Set up nanobot and open WebUI on this device?",
        retry_subcommand="webui",
        warn_bind_scope=True,
        save_on_provider_error=True,
        sync_templates_silent=True,
        sync_templates=_lazy_dependency("sync_workspace_templates"),
    )
    runtime_config = prepared.runtime_config
    provider_error = prepared.provider_error
    webui_url = prepared.webui_url
    changed_webui = prepared.changed_webui
    effective_gateway_port = gateway_port if gateway_port is not None else runtime_config.gateway.port

    if not dev:
        webui_bundle_mode = _webui_build_mode_for_interactive(yes=yes)
        _prepare_webui_bundle_for_gateway(runtime_config, mode=webui_bundle_mode)

    log_cursor = _start_gateway_log_cursor(runtime.paths.log_path)
    start_options = instance.start_options(port=effective_gateway_port, auto_gateway_port=gateway_port is None,
                                           webui_port=port)

    def wait_until_ready() -> None:
        nonlocal webui_url, effective_gateway_port
        if instance.home is not None:
            try:
                endpoint = _ready_home_webui(runtime, instance)
            except ValueError as exc:
                raise typer.BadParameter(str(exc)) from exc
            if endpoint is not None:
                check_requested_ports(endpoint.port, endpoint.health_port)
                webui_url = _webui_browser_url(runtime_config, host=endpoint.host, port=endpoint.port)
                effective_gateway_port = endpoint.health_port
                return
        elif _wait_for_webui(webui_url, timeout_s=20):
            return
        console.print("[red]WebUI did not become ready. Check the gateway logs.[/red]")
        console.print(f"Logs: {runtime.paths.log_path}", markup=False)
        raise typer.Exit(1)

    def ensure_shared_gateway(*, client_lease: GatewayClientLease) -> None:
        result = client_lease.ensure_on_demand_gateway(start_options)
        restart_attempted = False
        if not result.ok and result.message == "gateway_already_running" and changed_webui:
            restart_attempted = True
            console.print("[yellow]WebUI config changed; restarting the background gateway.[/yellow]")
            result = runtime.restart(start_options, timeout_s=20)
        if not result.ok and (restart_attempted or result.message != "gateway_already_running"):
            action = "restarted" if restart_attempted else "started"
            console.print(f"[yellow]Gateway was not {action}: {result.message}[/yellow]")
            console.print(f"Logs: {result.status.log_path}")
            raise typer.Exit(1)
        wait_until_ready()

    def announce_ready(url: str, *, managed: bool, stops_on_exit: bool | None = None) -> None:
        _print_webui_ready(
            runtime_config, config_path, url, workspace=workspace, dev=dev, managed=managed,
            provider_error=provider_error, detached=detach, stops_on_exit=stops_on_exit,
        )
        if not no_open:
            _open_webui_browser(url, wait=False)

    from concurrent.futures import ThreadPoolExecutor

    if instance.home is not None:
        existing_gateway = active is not None
    else:
        import os

        expected_instance_id = hashlib.sha256(
            os.fsencode(instance.paths.state_path.resolve())
        ).hexdigest()
        with ThreadPoolExecutor(max_workers=1) as pool:
            gateway_probe = pool.submit(
                _tcp_endpoint_reachable, runtime_config.gateway.host, effective_gateway_port,
            )
            webui_ready = _webui_endpoint_reachable(webui_url)
            gateway_port_taken = gateway_probe.result()
        existing_gateway = gateway_port_taken and webui_ready and _gateway_health_ready(
            runtime_config.gateway.host,
            effective_gateway_port,
            expected_instance_id=expected_instance_id,
        )
        if not existing_gateway and (gateway_port_taken or webui_ready):
            other_nanobot_gateway = gateway_port_taken and _gateway_health_ready(
                runtime_config.gateway.host,
                effective_gateway_port,
            )
            _print_foreground_port_conflict(
                webui_url=webui_url,
                gateway_host=runtime_config.gateway.host,
                gateway_port=effective_gateway_port,
                webui_port_taken=webui_ready,
                gateway_port_taken=gateway_port_taken,
                existing_nanobot_gateway=other_nanobot_gateway,
            )
            raise typer.Exit(1)

    if detach:
        status = runtime.status()
        if existing_gateway and not status.running:
            raise typer.BadParameter("The existing gateway has another owner; use its launch command")
        request_gateway_icon(runtime.paths.state_path, enabled=not no_dock)
        if changed_webui and status.running:
            result = runtime.restart(start_options, timeout_s=20)
            if result.ok:
                result = runtime.start_background(start_options)
        else:
            result = runtime.start_background(start_options)
        if not result.ok and result.message != "gateway_already_running":
            console.print(f"[red]Gateway could not start: {result.message}[/red]")
            raise typer.Exit(1)
        wait_until_ready()
        announce_ready(webui_url, managed=True)
        return

    lease = GatewayClientLease(runtime, kind="webui")
    lease.acquire()
    desktop = ExitStack()
    try:
        if not existing_gateway:
            console.print("[dim]Starting WebUI…[/dim]")
            ensure_shared_gateway(client_lease=lease)
        elif changed_webui and runtime.status().running:
            ensure_shared_gateway(client_lease=lease)
            if instance.home is None and not (_gateway_health_ready(runtime_config.gateway.host, effective_gateway_port)
                                              and _webui_endpoint_reachable(webui_url)):
                console.print("[red]Gateway did not become ready after the config update.[/red]")
                raise typer.Exit(1)

        elif instance.home is not None:
            wait_until_ready()

        if setup_lock is not None:
            setup_lock.release()
        if dev:
            from nanobot.webui.dev import (
                WebUIDevError,
                webui_dev_browser_url,
                webui_dev_proxy_target,
            )

            def _print_dev_output(message: str) -> None:
                console.print(message, style="dim", markup=False)

            dev_browser_url = webui_dev_browser_url(webui_url, port=dev_port)
            run_dev_server = _lazy_dependency("run_webui_dev_server")
            try:
                with run_dev_server(
                    target_url=webui_dev_proxy_target(webui_url),
                    port=dev_port,
                    output=_print_dev_output,
                ) as dev_server:
                    live_status = runtime.status()
                    managed = not existing_gateway or live_status.running
                    stops_on_exit = (
                        _release_stops_gateway(live_status)
                        if getattr(live_status, "lifetime", None) is not None
                        else not existing_gateway
                    )
                    desktop.enter_context(dock_icon(
                        dev_browser_url, instance=runtime.paths.state_path, enabled=not no_dock,
                    ))
                    announce_ready(dev_browser_url, managed=managed, stops_on_exit=stops_on_exit)
                    if managed:
                        _attach_to_background_gateway(
                            runtime,
                            log_cursor=log_cursor,
                            poll_hook=dev_server.ensure_running,
                            stops_gateway_on_exit=stops_on_exit,
                        )
                    else:
                        _wait_with_existing_foreground_gateway(
                            runtime_config.gateway.host,
                            effective_gateway_port,
                            dev_server,
                        )
            except WebUIDevError as exc:
                console.print(f"[red]Error: {exc}[/red]")
                raise typer.Exit(1) from exc
            return

        live_status = runtime.status()
        managed = not existing_gateway or live_status.running
        stops_on_exit = (
            _release_stops_gateway(live_status)
            if getattr(live_status, "lifetime", None) is not None
            else not existing_gateway
        )
        desktop.enter_context(dock_icon(
            webui_url, instance=runtime.paths.state_path, enabled=managed and not no_dock,
        ))
        announce_ready(webui_url, managed=managed, stops_on_exit=stops_on_exit)
        if managed:
            _attach_to_background_gateway(
                runtime,
                log_cursor=log_cursor,
                stops_gateway_on_exit=stops_on_exit,
            )
    finally:
        desktop.close()
        lease.release(wait_for_stop=False)
