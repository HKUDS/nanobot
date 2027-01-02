from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

import typer
from loguru import logger
from rich.console import Console

from nanobot.cli.runtime_config import resolve_launch_selectors
from nanobot.cli.webui_support import (
    _gateway_health_bind_note,
    _gateway_health_url,
    _local_http_url,
    _webui_channel_enabled,
    _webui_config_dict,
)
from nanobot.gateway import (
    GatewayAlreadyRunningError,
    GatewayInstance,
    GatewayRuntime,
    GatewayStartOptions,
    GatewayStatus,
)
from nanobot.gateway.service import (
    GatewayServiceInstaller,
    GatewayServiceOptions,
    GatewayServiceResult,
    ServiceManagerKind,
)
from nanobot.utils.log_config import add_console_log_sink

if TYPE_CHECKING:
    from collections.abc import Callable

    from nanobot.config.schema import Config
    from nanobot.webui.build import BuildMode

    RuntimeConfigLoader = Callable[[str | None, str | None], Config]
    GatewayRunner = Callable[..., None]
    GatewayConfigValidator = Callable[[Config], str | None]
    GatewayRuntimeFactory = Callable[..., Any]
    GatewayServiceFactory = Callable[[], Any]
    WebUIBundlePreparer = Callable[[Config, BuildMode], None]


def _resolved_config_selector(config: str | None) -> Path:
    if config:
        return Path(config).expanduser().resolve(strict=False)
    from nanobot.config.loader import get_config_path

    return get_config_path().resolve(strict=False)


def create_gateway_app(
    *,
    console: Console,
    log_handler_id: int,
    load_runtime_config: RuntimeConfigLoader,
    run_gateway: GatewayRunner,
    validate_startup_config: GatewayConfigValidator | None = None,
    runtime_factory: GatewayRuntimeFactory | None = None,
    service_factory: GatewayServiceFactory | None = None,
    prepare_webui_bundle: WebUIBundlePreparer | None = None,
) -> typer.Typer:
    gateway_app = typer.Typer(
        description="Start and manage the nanobot gateway.",
        invoke_without_command=True,
        no_args_is_help=False,
    )

    def configure_logging(verbose: bool) -> None:
        if not verbose:
            return
        logger.remove(log_handler_id)
        add_console_log_sink(sys.stderr, level="DEBUG")

    def instance_for_selectors(
        *,
        workspace: str | None = None,
        config: str | None = None,
    ) -> GatewayInstance:
        return GatewayInstance.resolve(
            config_path=_resolved_config_selector(config),
            workspace=workspace,
        )

    def runtime_for_instance(*, workspace: str | None = None, config: str | None = None):
        if runtime_factory is not None:
            return runtime_factory(workspace=workspace, config=config)
        instance = instance_for_selectors(workspace=workspace, config=config)
        return GatewayRuntime(paths=instance.paths)

    def service_installer():
        return service_factory() if service_factory is not None else GatewayServiceInstaller()

    def interactive_build_mode() -> BuildMode:
        return "warn"

    def start_options(
        *,
        port: int | None,
        verbose: bool,
        workspace: str | None,
        config: str | None,
        loaded_config: Config | None = None,
        webui_port: int | None = None,
    ) -> GatewayStartOptions:
        cfg = loaded_config or load_runtime_config(config, workspace)
        return instance_for_selectors(
            workspace=workspace,
            config=config,
        ).start_options(
            port=port if port is not None else cfg.gateway.port,
            verbose=verbose,
            auto_gateway_port=port is None,
            webui_port=webui_port,
        )

    def _configured_webui_endpoint(
        config_path: str | None,
    ) -> tuple[str, int] | None:
        if not config_path:
            return None
        import json

        try:
            raw = cast(object, json.loads(Path(config_path).read_text(encoding="utf-8-sig")))
        except (OSError, ValueError):
            return None
        if not isinstance(raw, dict):
            return None
        raw_dict = cast(dict[str, Any], raw)
        channels = raw_dict.get("channels")
        ws = cast(dict[str, Any], channels).get("websocket") if isinstance(channels, dict) else None
        if ws is None:
            return ("127.0.0.1", 8765)
        if not isinstance(ws, dict):
            return None
        ws_dict = cast(dict[str, Any], ws)
        if ws_dict.get("enabled") is False:
            return None
        if str(ws_dict.get("unixSocketPath") or ws_dict.get("unix_socket_path") or "").strip():
            return None
        host = str(ws_dict.get("host") or "127.0.0.1")
        raw_port = ws_dict.get("port", 8765)
        if isinstance(raw_port, bool) or not isinstance(raw_port, int):
            return None
        return (host, raw_port)

    def _resolve_webui_endpoint(
        status: GatewayStatus,
        *,
        config: Config | None = None,
    ) -> tuple[str, int] | None:
        if status.webui_port is not None:
            return (status.webui_host or "127.0.0.1", status.webui_port)
        if config is not None:
            if not _webui_channel_enabled(config):
                return None
            ws_cfg = _webui_config_dict(config)
            if str(ws_cfg.get("unixSocketPath") or "").strip():
                return None
            return (str(ws_cfg.get("host") or "127.0.0.1"), int(ws_cfg.get("port") or 8765))
        if status.running:
            return _configured_webui_endpoint(status.config_path)
        return None

    def print_status(status: GatewayStatus, *, config: Config | None = None) -> None:
        console.print(f"Running: {'yes' if status.running else 'no'}")
        console.print(f"Reason: {status.reason}")
        if status.pid is not None:
            console.print(f"PID: {status.pid}")
        if status.port is not None:
            health_host = status.health_host or (config.gateway.host if config is not None else "127.0.0.1")
            health_url = _gateway_health_url(health_host, status.port)
            console.print(
                f"Health Endpoint ({status.port}): {health_url}{_gateway_health_bind_note(health_host)}"
            )
        webui_endpoint = _resolve_webui_endpoint(status, config=config)
        if webui_endpoint is not None:
            webui_host, webui_port = webui_endpoint
            webui_url = _local_http_url(webui_host, webui_port)
            console.print(
                f"WebUI Endpoint ({webui_port}): {webui_url}{_gateway_health_bind_note(webui_host)}"
            )
        if status.started_at is not None:
            console.print(f"Started At: {status.started_at}")
        if status.running:
            console.print(f"Launch Mode: {status.launch_mode}")
            console.print(f"Lifetime: {status.lifetime}")
            console.print(f"Clients: {status.clients}")
        console.print(f"State: {status.state_path}")
        console.print(f"Logs: {status.log_path}")

    def print_service_result(result: GatewayServiceResult) -> None:
        console.print(f"Manager: {result.manager}")
        if result.path is not None:
            console.print(f"Path: {result.path}")
        if result.commands:
            console.print("Commands:")
            for command in result.commands:
                console.print("  " + " ".join(command))
        if result.content is not None:
            console.print()
            console.print(result.content)

    @gateway_app.callback(invoke_without_command=True)
    def gateway(  # pyright: ignore[reportUnusedFunction]
        ctx: typer.Context,
        port: int | None = typer.Option(None, "--port", "-p", description="Gateway port"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", description="Workspace directory"),
        verbose: bool = typer.Option(False, "--verbose", "-v", description="Verbose output"),
        config: str | None = typer.Option(None, "--config", "-c", description="Path to config file"),
        foreground: bool = typer.Option(False, "--foreground", description="Run in the foreground"),
        background: bool = typer.Option(False, "--background", description="Start as a background process"),
        webui_port: int | None = typer.Option(None, "--webui-port", ge=1, le=65535, hidden=True),
    ) -> None:
        """Start the nanobot gateway."""
        if ctx.invoked_subcommand is not None:
            if config is not None or workspace is not None:
                ctx.fail(
                    "--config and --workspace must follow a management subcommand that "
                    "supports them. See "
                    f"'nanobot gateway {ctx.invoked_subcommand} --help'."
                )
            return
        if foreground and background:
            console.print("[red]Error: --foreground and --background cannot be used together.[/red]")
            raise typer.Exit(1)
        config, workspace = resolve_launch_selectors(config, workspace)
        if background:
            cfg = load_runtime_config(config, workspace)
            if validate_startup_config is not None:
                validate_startup_config(cfg)
            if prepare_webui_bundle is not None:
                prepare_webui_bundle(cfg, interactive_build_mode())
            runtime = runtime_for_instance(workspace=workspace, config=config)
            result = runtime.start_background(
                start_options(
                    port=port,
                    verbose=verbose,
                    workspace=workspace,
                    config=config,
                    loaded_config=cfg,
                    webui_port=webui_port,
                )
            )
            if (
                result.message == "gateway_already_running"
                and result.status.launch_mode == "foreground"
            ):
                console.print(
                    "[yellow]Gateway is already running in the foreground; "
                    "it cannot be detached in place.[/yellow]"
                )
                console.print(
                    "[dim]Stop it with its service manager if supervised, or use "
                    "`nanobot gateway stop`; then run `nanobot gateway --background`.[/dim]"
                )
                print_status(result.status)
                raise typer.Exit(1)
            if (
                result.message == "gateway_already_running"
                and result.status.launch_mode == "unknown"
                and result.status.lifetime == "explicit"
            ):
                console.print(
                    "[yellow]Gateway is already running, but this older process did "
                    "not record whether it is attached or detached.[/yellow]"
                )
                console.print(
                    "[dim]Stop it first, then rerun `nanobot gateway --background` "
                    "to establish an unambiguous lifecycle.[/dim]"
                )
                print_status(result.status)
                raise typer.Exit(1)
            if result.ok:
                console.print("[green]Gateway started in the background.[/green]")
                print_status(runtime.status(), config=cfg)
                return
            if result.message == "gateway_already_running":
                if result.promoted:
                    console.print(
                        "[green]Existing on-demand gateway promoted to persistent "
                        "background mode.[/green]"
                    )
                    console.print(
                        "[dim]It will keep running after all local clients exit; "
                        "use `nanobot gateway stop` to stop it.[/dim]"
                    )
                else:
                    console.print(
                        "[yellow]Gateway is already running in persistent "
                        "background mode.[/yellow]"
                    )
                print_status(runtime.status(), config=cfg)
                return
            console.print(f"[yellow]Gateway was not started: {result.message}[/yellow]")
            print_status(result.status)
            raise typer.Exit(1)

        configure_logging(verbose)
        cfg = load_runtime_config(config, workspace)
        instance = instance_for_selectors(workspace=workspace, config=config)
        unconfigured_provider_error = None
        if validate_startup_config is not None:
            unconfigured_provider_error = validate_startup_config(cfg)
        try:
            run_gateway(
                cfg,
                port=port,
                verbose=verbose,
                webui_bundle_mode=interactive_build_mode(),
                unconfigured_provider_error=unconfigured_provider_error,
                gateway_instance=instance,
                **({"webui_port": webui_port} if webui_port is not None else {}),
            )
        except GatewayAlreadyRunningError as exc:
            console.print("[yellow]Gateway is already running.[/yellow]")
            print_status(exc.status)
            raise typer.Exit(1) from None

    @gateway_app.command("status")
    def gateway_status(  # pyright: ignore[reportUnusedFunction]
        workspace: str | None = typer.Option(None, "--workspace", "-w", description="Workspace directory"),
        config: str | None = typer.Option(None, "--config", "-c", description="Path to config file"),
    ) -> None:
        """Show the background gateway status."""
        print_status(runtime_for_instance(workspace=workspace, config=config).status())

    @gateway_app.command("logs")
    def gateway_logs(  # pyright: ignore[reportUnusedFunction]
        tail: int = typer.Option(200, "--tail", description="Number of recent lines to show"),
        follow: bool = typer.Option(True, "--follow/--no-follow", description="Follow new log output"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", description="Workspace directory"),
        config: str | None = typer.Option(None, "--config", "-c", description="Path to config file"),
    ) -> None:
        """Show background gateway logs."""
        runtime = runtime_for_instance(workspace=workspace, config=config)
        if follow:
            raise typer.Exit(runtime.follow_logs(tail=tail))
        lines = runtime.read_log_tail(tail=tail)
        if not lines:
            console.print("[dim]No gateway log output available yet.[/dim]")
            return
        for line in lines:
            console.print(line)

    @gateway_app.command("stop")
    def gateway_stop(  # pyright: ignore[reportUnusedFunction]
        timeout: int = typer.Option(20, "--timeout", description="Stop timeout in seconds"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", description="Workspace directory"),
        config: str | None = typer.Option(None, "--config", "-c", description="Path to config file"),
    ) -> None:
        """Stop the background gateway."""
        runtime = runtime_for_instance(workspace=workspace, config=config)
        result = runtime.stop(timeout_s=timeout)
        if result.ok:
            console.print("[green]Gateway stopped.[/green]")
        else:
            console.print(f"[yellow]Gateway was not stopped: {result.message}[/yellow]")
        print_status(result.status)
        if not result.ok and result.message != "gateway_not_running":
            raise typer.Exit(1)

    @gateway_app.command("restart")
    def gateway_restart(  # pyright: ignore[reportUnusedFunction]
        port: int | None = typer.Option(None, "--port", "-p", description="Gateway port"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", description="Workspace directory"),
        verbose: bool = typer.Option(False, "--verbose", "-v", description="Verbose output"),
        config: str | None = typer.Option(None, "--config", "-c", description="Path to config file"),
        timeout: int = typer.Option(20, "--timeout", description="Restart timeout in seconds"),
    ) -> None:
        """Restart the background gateway."""
        from nanobot.config.home import get_selected_home_path

        runtime = runtime_for_instance(workspace=workspace, config=config)
        webui_port: int | None = None
        if get_selected_home_path() is not None:
            current = runtime.status()
            if current.running:
                config = config or current.config_path
                workspace = workspace or current.workspace
                if "--webui-port" in current.command:
                    index = current.command.index("--webui-port")
                    raw_port = current.command[index + 1] if index + 1 < len(current.command) else ""
                    webui_port = int(raw_port) if raw_port.isdigit() else current.webui_port
                if port is None and "--port" in current.command:
                    port = current.port
        config, workspace = resolve_launch_selectors(config, workspace)
        cfg = load_runtime_config(config, workspace)
        if validate_startup_config is not None:
            validate_startup_config(cfg)
        if prepare_webui_bundle is not None:
            prepare_webui_bundle(cfg, interactive_build_mode())
        result = runtime.restart(
            start_options(
                port=port,
                webui_port=webui_port,
                verbose=verbose,
                workspace=workspace,
                config=config,
                loaded_config=cfg,
            ),
            timeout_s=timeout,
        )
        if result.ok:
            console.print("[green]Gateway restarted in the background.[/green]")
            print_status(result.status, config=cfg)
            return
        if result.message == "gateway_not_running":
            console.print("[yellow]Gateway is not running; there is nothing to restart.[/yellow]")
            console.print(
                "[dim]Start a persistent gateway with `nanobot gateway --background`.[/dim]"
            )
            print_status(result.status)
            raise typer.Exit(1)
        if result.message == "gateway_foreground_restart_required":
            console.print(
                "[yellow]Gateway is running in the foreground and cannot "
                "be restarted as a background process.[/yellow]"
            )
            console.print(
                "[dim]Restart it with its service manager if supervised, or stop it "
                "and run `nanobot gateway --background`.[/dim]"
            )
            print_status(result.status)
            raise typer.Exit(1)
        console.print(f"[red]Gateway restart failed: {result.message}[/red]")
        print_status(result.status)
        raise typer.Exit(1)

    @gateway_app.command("install-service")
    def gateway_install_service(  # pyright: ignore[reportUnusedFunction]
        port: int | None = typer.Option(None, "--port", "-p", description="Gateway port"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", description="Workspace directory"),
        verbose: bool = typer.Option(False, "--verbose", "-v", description="Verbose output"),
        config: str | None = typer.Option(None, "--config", "-c", description="Path to config file"),
        name: str = typer.Option("nanobot-gateway", "--name", description="Service name"),
        manager: ServiceManagerKind = typer.Option("auto", "--manager", description="auto, systemd, or launchd"),
        enable: bool = typer.Option(True, "--enable/--no-enable", description="Enable the service after writing it"),
        start_now: bool = typer.Option(True, "--start/--no-start", description="Start the service after writing it"),
        dry_run: bool = typer.Option(False, "--dry-run", description="Print generated service without installing"),
    ) -> None:
        """Install a systemd user service or macOS LaunchAgent for the gateway."""
        config, workspace = resolve_launch_selectors(config, workspace)
        options = GatewayServiceOptions(
            start=start_options(port=port, verbose=verbose, workspace=workspace, config=config),
            name=name,
            manager=manager,
            enable=enable,
            start_now=start_now,
        )
        try:
            result = service_installer().install(options, dry_run=dry_run)
        except subprocess.CalledProcessError as exc:
            console.print(f"[red]Service install failed while running: {' '.join(exc.cmd)}[/red]")
            raise typer.Exit(exc.returncode or 1) from exc
        except OSError as exc:
            console.print(f"[red]Service install failed: {exc}[/red]")
            raise typer.Exit(1) from exc
        if result.ok:
            console.print("[green]Gateway service installed.[/green]" if not dry_run else "[green]Gateway service dry run.[/green]")
            print_service_result(result)
            return
        console.print(f"[red]Gateway service was not installed: {result.message}[/red]")
        print_service_result(result)
        raise typer.Exit(1)

    @gateway_app.command("uninstall-service")
    def gateway_uninstall_service(  # pyright: ignore[reportUnusedFunction]
        name: str = typer.Option("nanobot-gateway", "--name", description="Service name"),
        manager: ServiceManagerKind = typer.Option("auto", "--manager", description="auto, systemd, or launchd"),
        dry_run: bool = typer.Option(False, "--dry-run", description="Print actions without uninstalling"),
    ) -> None:
        """Uninstall the system gateway service."""
        try:
            result = service_installer().uninstall(name=name, manager=manager, dry_run=dry_run)
        except subprocess.CalledProcessError as exc:
            console.print(f"[red]Service uninstall failed while running: {' '.join(exc.cmd)}[/red]")
            raise typer.Exit(exc.returncode or 1) from exc
        except OSError as exc:
            console.print(f"[red]Service uninstall failed: {exc}[/red]")
            raise typer.Exit(1) from exc
        if result.ok:
            console.print("[green]Gateway service uninstalled.[/green]" if not dry_run else "[green]Gateway service uninstall dry run.[/green]")
            print_service_result(result)
            return
        console.print(f"[red]Gateway service was not uninstalled: {result.message}[/red]")
        print_service_result(result)
        raise typer.Exit(1)

    return gateway_app
