from pathlib import Path

import typer
from pydantic import ValidationError
from rich.console import Console
from rich.markup import escape
from rich.text import Text

from nanobot.config.schema import Config

__all__ = [
    "_load_config_for_cli",
    "_load_inspection_config",
    "_load_runtime_config",
    "_migrate_cron_store",
    "_model_display",
    "_print_agent_start_error",
    "_print_config_error",
    "_print_model_setup_steps",
    "_print_runtime_config_validation_error",
    "_provider_setup_error",
    "_validate_session_storage",
    "resolve_launch_selectors",
]

console = Console()


def _model_display(config: Config) -> tuple[str, str]:
    resolved = config.resolve_preset()
    name = config.agents.defaults.model_preset
    tag = f" (preset: {name})" if name else ""
    return resolved.model, tag


def _print_config_error(error: Exception) -> None:
    from nanobot.config.errors import ConfigLoadError

    console.print(Text(str(error), style="red"), soft_wrap=True)
    if isinstance(error, ConfigLoadError):
        command = _status_command(error.path)
        console.print(f"[dim]Check again after editing: {escape(command)}[/dim]")


def _print_runtime_config_validation_error(
    error: ValidationError,
    *,
    config_path: Path,
    summary: str,
    path_prefix: tuple[str | int, ...],
    retry_command: str,
) -> None:
    from nanobot.config.errors import ConfigIssue, ConfigLoadError, validation_issues

    issues = tuple(
        ConfigIssue(
            path=(*path_prefix, *issue.path),
            message=issue.message,
        )
        for issue in validation_issues(error)
    )
    diagnostic = ConfigLoadError(
        config_path,
        kind="invalid_schema",
        summary=summary,
        issues=issues,
    )
    console.print(Text(str(diagnostic), style="red"))
    console.print(f"[dim]Fix the listed setting, then retry: {escape(retry_command)}[/dim]")


def _command_for_config(subcommand: list[str], config_path: Path) -> str:
    import shlex

    from nanobot.config.home import get_selected_home_path

    home = get_selected_home_path()
    if home is not None:
        parts = ["nanobot", "--home", str(home), *subcommand]
        if config_path != home / "config.json":
            parts.extend(["--config", str(config_path)])
        return shlex.join(parts)
    return f'nanobot {" ".join(subcommand)} --config "{config_path}"'


def _status_command(config_path: Path) -> str:
    return _command_for_config(["status"], config_path)


def _print_model_setup_steps(config_path: Path) -> None:
    console.print(
        f"  WebUI: run [cyan]{escape(_command_for_config(['webui'], config_path))}[/cyan], "
        "then open Settings → Models",
        soft_wrap=True,
    )
    console.print(
        f"  CLI:   run [cyan]{escape(_command_for_config(['onboard', '--wizard'], config_path))}[/cyan]",
        soft_wrap=True,
    )
    console.print(f"  Check: [cyan]{escape(_status_command(config_path))}[/cyan]", soft_wrap=True)


def _print_agent_start_error(error: ValueError) -> None:
    from nanobot.config.loader import get_config_path

    console.print(Text(f"Agent cannot start: {error}", style="red"))
    console.print("Complete provider/model setup:")
    _print_model_setup_steps(get_config_path())


def _load_config_for_cli(
    config_path: Path | None = None,
    *,
    resolve_env: bool = False,
) -> Config:
    from nanobot.config.errors import ConfigLoadError
    from nanobot.config.loader import load_config, resolve_config_env_vars

    try:
        loaded = load_config(config_path)
        if resolve_env:
            loaded = resolve_config_env_vars(loaded)
        return loaded
    except ConfigLoadError as exc:
        _print_config_error(exc)
        raise typer.Exit(1) from exc


def resolve_launch_selectors(
    config: str | None, workspace: str | None, *, live: tuple[str | None, str | None] | None = None,
) -> tuple[str | None, str | None]:
    from nanobot.config.home import get_selected_home_path
    from nanobot.config.selectors import HomeSelectorMismatchError, resolve_home_selectors

    try:
        return resolve_home_selectors(get_selected_home_path(), config, workspace, live=live)
    except HomeSelectorMismatchError as exc:
        raise typer.BadParameter(str(exc)) from exc
    except ValueError as exc:
        _print_config_error(exc)
        raise typer.Exit(1) from exc


def _load_runtime_config(config: str | None = None, workspace: str | None = None) -> Config:
    from nanobot.config.loader import set_config_path
    from nanobot.providers import langfuse

    config_path = None
    if config:
        config_path = Path(config).expanduser().resolve()
        if not config_path.exists():
            console.print(f"[red]Error: Config file not found: {config_path}[/red]")
            raise typer.Exit(1)
        set_config_path(config_path)
        console.print(f"[dim]Using config: {config_path}[/dim]")

    loaded = _load_config_for_cli(config_path, resolve_env=True)
    if workspace:
        loaded.agents.defaults.workspace = workspace
    _validate_session_storage(loaded, workspace_override=workspace)
    langfuse.enabled = loaded.agents.defaults.langfuse_enabled
    return loaded


def _validate_session_storage(config: Config, *, workspace_override: str | None = None) -> None:
    from nanobot.config.loader import get_config_path

    config_path = get_config_path().expanduser().resolve(strict=False)
    data_dir = config.runtime_data_dir or config_path.parent
    sessions = (data_dir / "sessions").resolve(strict=False)
    workspace = config.workspace_path.resolve(strict=False)
    if not sessions.is_relative_to(workspace):
        return

    source = "--workspace" if workspace_override else "agents.defaults.workspace"
    console.print(Text("Cannot start: chat history must be outside the workspace.", style="red"))
    console.print()
    console.print(Text(f"Workspace ({source}): {workspace}"))
    console.print(Text(f"Chat history: {sessions}"))
    console.print()
    console.print("To fix, keep the workspace in place:")
    console.print("  1. Stop the instance and back up its files.")
    console.print("  2. Move config.json and its runtime data outside the workspace.")
    console.print("  3. Restart with --config pointing to the moved config file.")
    console.print("Migration help: docs/troubleshooting.md")
    raise typer.Exit(1)


def _load_inspection_config(
    config: str | None = None,
    workspace: str | None = None,
) -> tuple[Path, Config]:
    from nanobot.config.errors import ConfigLoadError
    from nanobot.config.loader import get_config_path, load_config, set_config_path

    config, workspace = resolve_launch_selectors(config, workspace)
    config_path = None
    if config:
        config_path = Path(config).expanduser().resolve(strict=False)
        set_config_path(config_path)
        console.print(f"[dim]Using config: {config_path}[/dim]")

    display_path = config_path or get_config_path()
    try:
        loaded = load_config(config_path)
    except ConfigLoadError as exc:
        _print_config_error(exc)
        raise typer.Exit(1) from exc
    except ValueError as exc:
        console.print(f"[red]Error: {exc}[/red]")
        raise typer.Exit(1) from exc
    if workspace:
        loaded.agents.defaults.workspace = workspace
    return display_path, loaded


def _migrate_cron_store(config: "Config") -> None:
    from nanobot.config.paths import get_cron_dir

    legacy_path = get_cron_dir() / "jobs.json"
    new_path = config.workspace_path / "cron" / "jobs.json"
    if legacy_path.is_file() and not new_path.exists():
        new_path.parent.mkdir(parents=True, exist_ok=True)
        import shutil

        shutil.move(str(legacy_path), str(new_path))


def _provider_setup_error(config: Config) -> str | None:
    from nanobot.providers.factory import validate_provider_setup

    try:
        validate_provider_setup(config)
    except ValueError as exc:
        return str(exc)
    return None
