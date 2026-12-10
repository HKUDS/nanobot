# pyright: reportConstantRedefinition=false, reportMissingTypeStubs=false, reportPrivateUsage=false, reportUnusedFunction=false, reportUnusedImport=false

import asyncio
import os
import sys
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

if sys.platform == "win32":
    if sys.stdout.encoding != "utf-8":
        os.environ["PYTHONIOENCODING"] = "utf-8"
        with suppress(Exception):
            for stream in (sys.stdout, sys.stderr):
                reconfigure = getattr(stream, "reconfigure", None)
                if callable(reconfigure):
                    reconfigure(encoding="utf-8", errors="replace")

# Keep console encoding setup before importing CLI UI/logging libraries.
import typer  # noqa: E402
from typer.core import TyperGroup  # noqa: E402

from nanobot.utils.log_config import configure_console_logging  # noqa: E402

_log_handler_id = configure_console_logging(sys.stderr)


from rich.console import Console  # noqa: E402
from rich.markup import escape  # noqa: E402
from rich.table import Table  # noqa: E402
from rich.text import Text  # noqa: E402

from nanobot import __logo__, __version__  # noqa: E402
from nanobot.cli.agent import agent  # noqa: E402
from nanobot.cli.gateway import create_gateway_app  # noqa: E402
from nanobot.cli.log_control import _set_nanobot_logs  # noqa: E402
from nanobot.cli.process_identity import set_cli_process_identity  # noqa: E402
from nanobot.cli.provider import provider_app  # noqa: E402
from nanobot.cli.runtime_config import (  # noqa: E402
    _load_inspection_config,
    _load_runtime_config,
    _model_display,
    _print_config_error,
    _print_model_setup_steps,
    _provider_setup_error,
    resolve_launch_selectors,
)
from nanobot.cli.update import update  # noqa: E402
from nanobot.cli.webui import webui  # noqa: E402
from nanobot.cli.webui_support import (  # noqa: E402
    _prepare_webui_bundle_for_gateway,
    _validate_gateway_startup,
)
from nanobot.config.paths import get_workspace_path  # noqa: E402
from nanobot.config.schema import Config  # noqa: E402
from nanobot.utils.helpers import sanitize_surrogates as _sanitize_surrogates  # noqa: E402,F401
from nanobot.utils.helpers import (  # noqa: E402
    sync_workspace_templates,
)

if TYPE_CHECKING:
    from nanobot.cli.terminal import SafeFileHistory as SafeFileHistory


def __getattr__(name: str) -> Any:
    # Keep the former history import path without loading the interactive CLI at startup.
    if name == "SafeFileHistory":
        from nanobot.cli.terminal import SafeFileHistory

        return SafeFileHistory
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _run_gateway(*args: Any, **kwargs: Any) -> None:
    # Load the agent and channel runtime only for commands that start the gateway.
    from nanobot.cli.gateway_runtime import _run_gateway as run_gateway

    run_gateway(*args, **kwargs)


class _DesktopAwareGroup(TyperGroup):
    def parse_args(self, ctx: Any, args: list[str]) -> list[str]:
        # Keep exact arguments: explicitly passing even a default-valued option
        # must bypass the picker. Also covers older commands:app launchers.
        ctx.meta["desktop_target_args"] = list(args)
        return super().parse_args(ctx, args)


app = typer.Typer(
    cls=_DesktopAwareGroup,
    name="nanobot",
    context_settings={"help_option_names": ["-h", "--help"]},
    help=f"{__logo__} nanobot - Personal AI Assistant",
    epilog=(
        "Run `nanobot` without a subcommand to start the terminal agent. "
        "Use `nanobot agent --help` for agent options."
    ),
    invoke_without_command=True,
    no_args_is_help=False,
)

console = Console()
app.command()(update)

from nanobot.cli.remote import app as remote_app  # noqa: E402

app.add_typer(remote_app, name="remote")

def version_callback(value: bool):
    if value:
        console.print(f"{__logo__} nanobot v{__version__}")
        raise typer.Exit()


@app.callback(invoke_without_command=True)
def main(
    ctx: typer.Context,
    home: Path | None = typer.Option(
        None, "--home", help="Instance root directory",
        file_okay=False,
    ),
    version: bool = typer.Option(
        None, "--version", "-v", callback=version_callback, is_eager=True
    ),
):
    """nanobot - Personal AI Assistant."""
    if home is not None:
        from nanobot.config.home import get_selected_home_path, set_home_path
        from nanobot.config.loader import set_config_path

        previous_home = get_selected_home_path()
        previous_config = set_config_path(None)
        set_home_path(home)
        ctx.call_on_close(lambda: set_home_path(previous_home))
        ctx.call_on_close(lambda: set_config_path(previous_config))
    # Editable/source installs can retain an older generated console script that
    # imports this Typer app directly instead of ``nanobot.cli.entry``. Keep the
    # role identity correct until that launcher is regenerated.
    command = ctx.invoked_subcommand
    set_cli_process_identity([command] if command else ["agent"])
    from nanobot.cli.desktop_target import dispatch_bare_desktop_target

    raw_args = ctx.meta.get("desktop_target_args")
    if isinstance(raw_args, list):
        desktop_exit = dispatch_bare_desktop_target(cast(list[str], raw_args))
        if desktop_exit is not None:
            raise typer.Exit(desktop_exit)
    if command is None:
        from nanobot.cli.entry import _run_agent

        _run_agent([], prog_name="nanobot")


@app.command(
    "serve",
    hidden=True,
    add_help_option=False,
    context_settings={"allow_extra_args": True, "ignore_unknown_options": True},
)
def _retired_serve() -> None:
    """Explain the removal without processing flags from old launch scripts."""
    typer.echo(
        "'nanobot serve' has been removed. No API server was started.\n"
        "To chat in your browser, run 'nanobot webui'.\n"
        "The old /v1 endpoints have no drop-in replacement.",
        err=True,
    )
    raise typer.Exit(2)


@app.command()
def acp(
    workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
    acp_version: Literal["auto", "1", "2"] = typer.Option("auto", help="Negotiate ACP or require a specific version"),
    allow_client_mcp: bool = typer.Option(False, "--allow-client-mcp", help="Trust this client to supply MCP servers for its sessions"),
) -> None:
    """Let a local Agent Client Protocol client drive nanobot over stdio."""
    from contextlib import redirect_stdout

    with redirect_stdout(sys.stderr):
        from nanobot.acp.server import serve
        from nanobot.config.home import get_home_path
        from nanobot.config.loader import get_config_path
        from nanobot.config.paths import get_data_dir
        from nanobot.data_access import data_access, profile_data_paths
        from nanobot.nanobot import Nanobot

        config, workspace = resolve_launch_selectors(config, workspace)
        runtime_config = _load_runtime_config(config, workspace)
        paths = profile_data_paths(home=get_home_path(), data_dir=get_data_dir(),
                                   config=get_config_path(), workspace=runtime_config.workspace_path)
    with data_access(paths):
        with redirect_stdout(sys.stderr):
            try:
                bot = Nanobot.from_runtime_config(runtime_config)
            except ValueError as exc:
                raise typer.BadParameter(str(exc)) from exc
        asyncio.run(serve(bot, version=acp_version, allow_client_mcp=allow_client_mcp))


def _interactive_terminal() -> bool:
    return sys.stdin.isatty() and sys.stdout.isatty()


@app.command()
def onboard(
    workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
    wizard: bool = typer.Option(False, "--wizard", help="Open guided configuration in the Agent TUI"),
    non_interactive_refresh: bool = typer.Option(False, "--refresh", help="Refresh config, preserving existing settings without prompting"),
):
    """Initialize nanobot configuration and workspace."""
    from nanobot.config.home import get_selected_home_path
    from nanobot.config.loader import (
        get_config_path,
        load_config_for_setup,
        save_config,
        set_config_path,
    )

    config, workspace = resolve_launch_selectors(config, workspace)
    explicit_config = config is not None
    if config:
        config_path = Path(config).expanduser().resolve()
        set_config_path(config_path)
        console.print(f"[dim]Using config: {config_path}[/dim]")
    else:
        config_path = get_config_path()

    if wizard and not _interactive_terminal():
        raise typer.BadParameter(
            "the configuration wizard requires an interactive terminal; run `nanobot onboard` "
            "for non-interactive setup or `nanobot webui` to configure from a browser",
            param_hint="--wizard",
        )

    if wizard:
        from contextlib import ExitStack

        from nanobot.cli.tui_launcher import TuiSessionError, TuiUnavailableError, launch_tui
        from nanobot.cli.webui_support import home_setup_lock, prepare_local_gateway_profile
        from nanobot.gateway import GatewayInstance, GatewayRuntime

        selected_home = get_selected_home_path()
        with ExitStack() as stack:
            if selected_home is not None:
                instance = GatewayInstance.resolve(config_path=config_path, workspace=workspace)
                stack.enter_context(home_setup_lock(GatewayRuntime(paths=instance.paths)))
            prepare_local_gateway_profile(
                config_path,
                workspace=workspace,
                home=selected_home,
                persist_workspace=workspace is not None,
                yes=True,
                retry_subcommand="onboard",
                sync_templates_silent=False,
                sync_templates=sync_workspace_templates,
                workspace_resolver=get_workspace_path,
            )
            _onboard_plugins(config_path)
            loaded_config, _ = load_config_for_setup(config_path)
        try:
            exit_code = launch_tui(
                loaded_config,
                config_path=config_path.resolve(strict=False),
                workspace_override=workspace,
                session_id=None,
                theme="auto",
                initial_view="config",
            )
        except (TuiSessionError, TuiUnavailableError) as exc:
            console.print(f"[red]Native TUI unavailable: {exc}[/red]")
            console.print("[dim]Use `nanobot webui` to configure nanobot from a browser.[/dim]")
            raise typer.Exit(1) from exc
        if exit_code:
            raise typer.Exit(exit_code)
        loaded_config, _ = load_config_for_setup(config_path)
        console.print(f"[green]✓[/green] Config saved at {config_path}")
    else:
        overwrite = False
        if not non_interactive_refresh and config_path.exists():
            console.print(f"[yellow]Config already exists at {config_path}[/yellow]")
            console.print("  [bold]y[/bold] = overwrite with defaults (existing values will be lost)")
            console.print("  [bold]N[/bold] = refresh config, keeping existing values and adding new fields")
            overwrite = typer.confirm("Overwrite?")

        if overwrite:
            loaded_config = Config.for_new_profile()
            created = False
        else:
            loaded_config, created = load_config_for_setup(config_path)
        if workspace:
            loaded_config.agents.defaults.workspace = workspace

        save_config(loaded_config, config_path)
        if overwrite:
            console.print(f"[green]✓[/green] Config reset to defaults at {config_path}")
        elif created:
            console.print(f"[green]✓[/green] Created config at {config_path}")
        else:
            console.print(f"[green]✓[/green] Config refreshed at {config_path} (existing values preserved)")
        _onboard_plugins(config_path)

    workspace_path = get_workspace_path(loaded_config.workspace_path)
    if not workspace_path.exists():
        workspace_path.mkdir(parents=True, exist_ok=True)
        console.print(f"[green]✓[/green] Created workspace at {workspace_path}")

    sync_workspace_templates(workspace_path)

    home = get_selected_home_path()
    if home is not None:
        import shlex

        parts = ["nanobot", "--home", str(home), "webui"]
        if explicit_config and config_path != home / "config.json":
            parts.extend(["--config", str(config_path)])
        if workspace:
            parts.extend(["--workspace", str(workspace_path)])
        webui_cmd = shlex.join(parts)
    else:
        webui_cmd = "nanobot webui"
        if explicit_config:
            webui_cmd += f' -c "{config_path}"'

    typer.echo(f"\n✓ nanobot is ready. Run: {webui_cmd}")


def _onboard_plugins(config_path: Path) -> None:
    import json

    from nanobot.channels.contracts import channel_default_config
    from nanobot.channels.registry import discover_plugins
    from nanobot.config.loader import merge_missing_defaults

    plugins = discover_plugins()
    if not plugins:
        return

    with open(config_path, encoding="utf-8") as f:
        data = json.load(f)

    channels = data.setdefault("channels", {})
    for name, plugin in plugins.items():
        defaults = channel_default_config(plugin)
        if name not in channels:
            channels[name] = defaults
        else:
            channels[name] = merge_missing_defaults(channels[name], defaults)

    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)


def _print_enable_options(
    extras: dict[str, list[str] | None],
    channel_plugins: dict[str, Any],
    config: Config,
) -> None:
    from nanobot import optional_features as feature_support

    table = Table(title="Available Features")
    table.add_column("Name", style="cyan")
    table.add_column("Type")
    table.add_column("Enabled")

    for item in sorted(set(channel_plugins) | set(extras)):
        plugin = channel_plugins.get(item)
        is_channel = plugin is not None
        enabled = (
            feature_support.channel_enabled(
                config,
                item,
                plugin,
                default_enabled=plugin.default_enabled,
            )
            if is_channel
            else feature_support.extra_installed(item, extras[item])
        )
        table.add_row(
            item,
            "channel" if is_channel else "feature",
            "[green]yes[/green]" if enabled else "[dim]no[/dim]",
        )

    console.print(table)


def _read_trigger_cli_message(message: str | None) -> str:
    if message and message.strip():
        return message
    try:
        if not sys.stdin.isatty():
            content = sys.stdin.read()
            if content.strip():
                return content
    except Exception:
        pass
    console.print("[red]Error: trigger message is required[/red]")
    raise typer.Exit(1)


@app.command()
def trigger(
    trigger_id: str = typer.Argument(..., help="Trigger ID returned by /trigger"),
    message: str | None = typer.Argument(None, help="Message to deliver; stdin is used when omitted"),
    workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
):
    """Deliver a local trigger message to its bound chat session."""
    from nanobot.triggers.local_store import (
        LocalTriggerStore,
        TriggerDisabledError,
        TriggerNotFoundError,
        TriggerStoreError,
    )

    config, workspace = resolve_launch_selectors(config, workspace)
    runtime_config = _load_runtime_config(config, workspace)
    content = _read_trigger_cli_message(message)
    store = LocalTriggerStore(runtime_config.workspace_path)
    try:
        delivery = store.enqueue(trigger_id, content)
    except (TriggerNotFoundError, TriggerDisabledError) as exc:
        console.print(f"[red]Error: {exc}[/red]")
        raise typer.Exit(1) from exc
    except (TriggerStoreError, ValueError) as exc:
        console.print(f"[red]Error: {exc}[/red]")
        raise typer.Exit(1) from exc
    console.print(f"[green]Queued[/green] {delivery.trigger_id} ({delivery.id})")


app.command(name="webui")(webui)


app.add_typer(
    create_gateway_app(
        console=console,
        log_handler_id=_log_handler_id,
        load_runtime_config=_load_runtime_config,
        run_gateway=_run_gateway,
        validate_startup_config=_validate_gateway_startup,
        prepare_webui_bundle=lambda config, mode: _prepare_webui_bundle_for_gateway(
            config,
            mode=mode,
        ),
    ),
    name="gateway",
)


app.command(name="agent")(agent)


channels_app = typer.Typer(help="Manage channels")
app.add_typer(channels_app, name="channels")


@channels_app.command("status")
def channels_status(
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
):
    """Show channel status."""
    from nanobot import optional_features as feature_support
    from nanobot.channels.registry import discover_all

    _, loaded = _load_inspection_config(config=config)

    table = Table(title="Channel Status")
    table.add_column("Channel", style="cyan")
    table.add_column("Enabled")

    for name, cls in sorted(discover_all().items()):
        enabled = feature_support.channel_enabled(loaded, name)
        table.add_row(
            cls.display_name,
            "[green]\u2713[/green]" if enabled else "[dim]\u2717[/dim]",
        )

    console.print(table)


@channels_app.command("login")
def channels_login(
    channel_name: str = typer.Argument(..., help="Channel name (e.g. weixin, whatsapp)"),
    force: bool = typer.Option(False, "--force", "-f", help="Force re-authentication even if already logged in"),
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
):
    """Authenticate with a channel via QR code or other interactive login."""
    from nanobot.bus.queue import MessageBus
    from nanobot.channels.registry import discover_all

    _, loaded = _load_inspection_config(config=config)
    channel_cfg: Any = getattr(loaded.channels, channel_name, None) or {}

    all_channels = discover_all()
    if channel_name not in all_channels:
        available = ", ".join(all_channels.keys())
        console.print(f"[red]Unknown channel: {channel_name}[/red]  Available: {available}")
        raise typer.Exit(1)

    console.print(f"{__logo__} {all_channels[channel_name].display_name} Login\n")

    channel_factory = all_channels[channel_name]
    channel = channel_factory(channel_cfg, bus=MessageBus())

    success = asyncio.run(channel.login(force=force))

    if not success:
        raise typer.Exit(1)


plugins_app = typer.Typer(help="Manage optional nanobot features")
app.add_typer(plugins_app, name="plugins")


@plugins_app.command("list")
def plugins_list(
    config_path: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
):
    """List optional nanobot features."""
    from nanobot import optional_features as feature_support
    from nanobot.channels.registry import discover_plugins
    from nanobot.config.loader import load_config, set_config_path

    config_path, _ = resolve_launch_selectors(config_path, None)
    resolved_config_path = Path(config_path).expanduser().resolve() if config_path else None
    if resolved_config_path is not None:
        set_config_path(resolved_config_path)

    _print_enable_options(
        feature_support.optional_dependency_groups(),
        discover_plugins(),
        load_config(resolved_config_path),
    )


@plugins_app.command("enable")
def plugins_enable(
    name: str = typer.Argument(..., help="Feature name (e.g. weixin, matrix, bedrock)"),
    config_path: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
    logs: bool = typer.Option(False, "--logs/--no-logs", help="Show optional package install logs"),
):
    """Enable a nanobot feature."""
    from nanobot import optional_features as feature_support
    from nanobot.config.loader import get_config_path, set_config_path

    config_path, _ = resolve_launch_selectors(config_path, None)
    resolved_config_path = Path(config_path).expanduser().resolve() if config_path else None
    if resolved_config_path is not None:
        set_config_path(resolved_config_path)
    resolved_config_path = resolved_config_path or get_config_path()
    _set_nanobot_logs(logs)

    try:
        payload = feature_support.enable_optional_feature(
            name,
            config_path=resolved_config_path,
            runner=feature_support.run_install_command,
        )
    except feature_support.OptionalFeatureError as exc:
        console.print(f"[red]{escape(exc.message)}[/red]")
        raise typer.Exit(1) from exc

    message = payload.get("last_action", {}).get("message") or f"Enabled feature '{name}'"
    console.print(f"[green]{escape(message)}[/green]")


@plugins_app.command("disable")
def plugins_disable(
    name: str = typer.Argument(..., help="Channel name (e.g. telegram, matrix, slack)"),
    config_path: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
):
    """Disable a nanobot channel feature."""
    from nanobot import optional_features as feature_support
    from nanobot.config.loader import get_config_path, set_config_path

    config_path, _ = resolve_launch_selectors(config_path, None)
    resolved_config_path = Path(config_path).expanduser().resolve() if config_path else None
    if resolved_config_path is not None:
        set_config_path(resolved_config_path)
    resolved_config_path = resolved_config_path or get_config_path()

    try:
        payload = feature_support.disable_optional_feature(name, config_path=resolved_config_path)
    except feature_support.OptionalFeatureError as exc:
        console.print(f"[red]{escape(exc.message)}[/red]")
        raise typer.Exit(1) from exc

    message = payload.get("last_action", {}).get("message") or f"Disabled channel '{name}'"
    console.print(f"[green]{escape(message)}[/green] in {resolved_config_path}")


@app.command()
def status(
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
    workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
):
    """Show nanobot status."""
    from nanobot.config.home import get_selected_home_path

    selected_home = get_selected_home_path()
    config_path, loaded = _load_inspection_config(config=config, workspace=workspace)
    workspace_path = loaded.workspace_path

    console.print(f"{__logo__} nanobot Status\n")

    if selected_home is not None:
        console.print(Text(f"Home: {selected_home}"), soft_wrap=True)
    for label, path in (("Config", config_path), ("Workspace", workspace_path)):
        line = Text(f"{label}: {path} ")
        exists = path.exists()
        line.append("✓" if exists else "✗", style="green" if exists else "red")
        console.print(line, soft_wrap=True)

    if config_path.exists():
        from nanobot.config.errors import ConfigLoadError
        from nanobot.config.loader import resolve_config_env_vars, resolve_env_refs
        from nanobot.providers.registry import PROVIDERS

        _model, _preset_tag = _model_display(loaded)
        console.print(f"Model: {_model}{_preset_tag}")

        provider_ready = False
        try:
            resolved = resolve_config_env_vars(
                loaded.model_copy(deep=True),
                config_path=config_path,
            )
        except ConfigLoadError as exc:
            console.print("Agent: [red]✗ configuration is not ready[/red]")
            _print_config_error(exc)
        else:
            provider_error = _provider_setup_error(resolved)
            if provider_error:
                console.print(Text(f"Agent: ✗ {provider_error}", style="red"))
                console.print("Complete provider/model setup:")
                _print_model_setup_steps(config_path)
            else:
                provider_ready = True
                console.print("Agent: [green]✓ provider/model configuration is ready[/green]")

        for spec in PROVIDERS:
            p = getattr(loaded.providers, spec.name, None)
            if p is None:
                continue
            if spec.is_oauth:
                console.print(f"{spec.label}: [green]✓ (OAuth)[/green]")
            elif spec.is_local:
                if resolve_env_refs(p.api_base or ""):
                    console.print(f"{spec.label}: [green]✓ {p.api_base}[/green]")
                else:
                    console.print(f"{spec.label}: [dim]not set[/dim]")
            else:
                has_key = bool(resolve_env_refs(p.api_key or ""))
                console.print(f"{spec.label}: {'[green]✓[/green]' if has_key else '[dim]not set[/dim]'}")

        if provider_ready:
            console.print()
            if selected_home is not None:
                import shlex

                next_cmd = shlex.join(["nanobot", "--home", str(selected_home), "agent", "-m", "Hello!"])
                console.print(f"Next: [cyan]{escape(next_cmd)}[/cyan]", soft_wrap=True)
            else:
                console.print('Next: [cyan]nanobot agent -m "Hello!"[/cyan]')
            console.print(
                "[dim]Status does not call the model or verify network access and credentials.[/dim]"
            )
    else:
        console.print("Agent: [red]✗ configuration file not found[/red]")
        console.print("Create the provider/model configuration:")
        _print_model_setup_steps(config_path)


app.add_typer(provider_app, name="provider")


if __name__ == "__main__":
    app()
