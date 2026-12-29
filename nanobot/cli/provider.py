from __future__ import annotations

from collections.abc import Callable
from contextlib import suppress
from importlib import import_module
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, cast

import typer
from rich.console import Console

from nanobot import __logo__
from nanobot.providers.oauth_guidance import OAUTH_CLI_KIT_MISSING_MESSAGE

if TYPE_CHECKING:
    from nanobot.config.schema import ProvidersConfig
    from nanobot.providers.registry import ProviderSpec

console = Console()
provider_app = typer.Typer(help="Manage providers")
_PROVIDER_DISPLAY: dict[str, str] = {"openai_codex": "OpenAI Codex", "xai_grok": "xAI Grok",
    "github_copilot": "GitHub Copilot"}
_OAUTH_PROVIDER_DEFAULT_MODELS: dict[str, str] = {"openai_codex": "openai-codex/gpt-5.6-sol",
    "xai_grok": "xai-grok/grok-4.6", "github_copilot": "github-copilot/gpt-5.4-mini"}

class _OAuthToken(Protocol):
    access: str | None
    account_id: str | None

class _GetOAuthToken(Protocol):
    def __call__(self, *, proxy: str | None = None) -> _OAuthToken | None: ...

class _LoginOAuthInteractive(Protocol):
    def __call__(self, *, print_fn: Callable[[str], None], prompt_fn: Callable[[str], str], proxy: str | None = None) -> _OAuthToken | None: ...

class _OAuthProviderConfig(Protocol):
    token_filename: str

class _TokenStorage(Protocol):
    def get_token_path(self) -> Path: ...

class _FileTokenStorageFactory(Protocol):
    def __call__(self, *, token_filename: str) -> _TokenStorage: ...

def _required_module_attribute(module_name: str, attribute: str) -> object:
    try:
        return getattr(import_module(module_name), attribute)
    except AttributeError as exc:
        raise ImportError(f"{module_name}.{attribute} is unavailable") from exc

def _run_oauth_command(action: str, handlers: dict[str, Callable[[], None]], provider: str,
    config: str | None) -> ProviderSpec:
    from nanobot.providers.registry import PROVIDERS
    key = provider.replace("-", "_")
    if not (spec := next((s for s in PROVIDERS if s.name == key and s.is_oauth), None)):
        names = ", ".join(s.name.replace("_", "-") for s in PROVIDERS if s.is_oauth)
        console.print(f"[red]Unknown OAuth provider: {provider}[/red]  Supported: {names}")
        raise typer.Exit(1)
    if not (handler := handlers.get(spec.name)):
        console.print(f"[red]{action} not implemented for {spec.label}[/red]")
        raise typer.Exit(1)
    if config:
        from nanobot.config.loader import set_config_path
        path = Path(config).expanduser().resolve()
        set_config_path(path)
        console.print(f"[dim]Using config: {path}[/dim]")
    console.print(f"{__logo__} OAuth {action} - {spec.label}\n")
    handler()
    return spec

@provider_app.command("login")
def provider_login(provider: str = typer.Argument(...,
    help="OAuth provider (e.g. 'openai-codex', 'xai-grok', 'github-copilot')"), set_main: bool = typer.Option(False,
    "--set-main", "--main", help="Set this OAuth provider as the active agent provider after login"),
    model: str | None = typer.Option(None, "--model", "-m",
    help="Model to use when setting this provider as the active provider"), config: str | None = typer.Option(None,
    "--config", "-c", help="Path to config file")):
    """Authenticate with an OAuth provider."""
    from nanobot.cli.runtime_config import resolve_launch_selectors
    config, _ = resolve_launch_selectors(config, None)
    spec = _run_oauth_command("Login", _LOGIN_HANDLERS, provider, config)
    if set_main or model:
        from nanobot.config.loader import get_config_path, load_config, save_config, set_config_path
        resolved = Path(config).expanduser().resolve() if config else None
        if resolved is not None and get_config_path() != resolved:
            set_config_path(resolved)
            console.print(f"[dim]Using config: {resolved}[/dim]")
        cfg = load_config(resolved)
        selected_model = (model or "").strip() or _OAUTH_PROVIDER_DEFAULT_MODELS[spec.name]
        cfg.agents.defaults.model_preset, cfg.agents.defaults.provider, cfg.agents.defaults.model = None, spec.name, selected_model
        if spec.name == "xai_grok" and selected_model in {"xai-grok/grok-4.5", "xai-grok/grok-4.6"}:
            cfg.agents.defaults.context_window_tokens = 500_000
        save_config(cfg, resolved)
        console.print(f"[green]✓ Set {spec.name.replace('_', '-')} as the main provider[/green]  [dim]{selected_model}[/dim]")
        console.print(f"[dim]Saved: {resolved or get_config_path()}[/dim]")

@provider_app.command("logout")
def provider_logout(provider: str = typer.Argument(...,
    help="OAuth provider (e.g. 'openai-codex', 'xai-grok', 'github-copilot')"),
    config: str | None = typer.Option(None, "--config", "-c", help="Path to config file")):
    """Log out from an OAuth provider."""
    from nanobot.cli.runtime_config import resolve_launch_selectors
    config, _ = resolve_launch_selectors(config, None)
    _run_oauth_command("Logout", _LOGOUT_HANDLERS, provider, config)

def _login_proxy(use_proxy: Callable[[ProvidersConfig], bool]) -> str | None:
    from nanobot.config.loader import load_config, resolve_config_env_vars
    try:
        config = resolve_config_env_vars(load_config())
        return config.network.resolve_proxy(use_proxy(config.providers))
    except ValueError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(1) from exc

def _delete_oauth_files(token_path: Path, provider_label: str) -> None:
    removed_paths: list[Path] = []
    skipped: list[tuple[Path, OSError]] = []
    for path in (token_path, token_path.with_suffix(".lock")):
        try:
            path.unlink()
            removed_paths.append(path)
        except FileNotFoundError:
            continue
        except OSError as exc:
            skipped.append((path, exc))
    if not removed_paths and not skipped:
        console.print(f"[yellow]! No local OAuth credentials found for {provider_label}[/yellow]")
        return
    if removed_paths:
        console.print(f"[green]✓ Logged out from {provider_label}[/green]")
        for path in removed_paths:
            console.print(f"[dim]Removed: {path}[/dim]")
    for path, exc in skipped:
        console.print(f"[yellow]! Could not remove {path}: {exc}[/yellow]")

def _login_openai_codex() -> None:
    try:
        get_token = cast(_GetOAuthToken, _required_module_attribute("oauth_cli_kit", "get_token"))
        login_oauth_interactive = cast(_LoginOAuthInteractive, _required_module_attribute("oauth_cli_kit", "login_oauth_interactive"))
        proxy, token = _login_proxy(lambda p: p.openai_codex.use_proxy), None
        with suppress(Exception):
            token = get_token(proxy=proxy)
        if not (token and token.access):
            console.print("[cyan]Starting interactive OAuth login...[/cyan]\n")
            token = login_oauth_interactive(print_fn=lambda s: console.print(s), prompt_fn=lambda s: typer.prompt(s), proxy=proxy)
        if not (token and token.access):
            console.print("[red]✗ Authentication failed[/red]")
            raise typer.Exit(1)
        console.print(f"[green]✓ Authenticated with OpenAI Codex[/green]  [dim]{token.account_id}[/dim]")
    except ImportError:
        console.print(f"[red]{OAUTH_CLI_KIT_MISSING_MESSAGE}[/red]")
        raise typer.Exit(1)

def _login_xai_grok() -> None:
    from nanobot.providers.xai_oauth import get_xai_oauth_token, login_xai_oauth
    proxy, token = _login_proxy(lambda p: p.xai_grok.use_proxy), None
    with suppress(Exception):
        token = get_xai_oauth_token(proxy=proxy)
    if not (token and token.access):
        console.print("[cyan]Starting xAI browser sign-in for your X Premium / Grok subscription...[/cyan]\n")
        try:
            token = login_xai_oauth(print_fn=lambda m: console.print(m), prompt_fn=lambda p: typer.prompt(p), proxy=proxy)
        except Exception as exc:
            console.print(f"[red]Authentication error: {exc}[/red]")
            raise typer.Exit(1) from exc
    console.print(f"[green]✓ Authenticated with xAI[/green]  [dim]{token.account_id or 'xAI account'}[/dim]")
    console.print("[dim]Hosted X Search is enabled automatically when the selected model supports it.[/dim]")

def _login_github_copilot() -> None:
    try:
        from nanobot.providers.github_copilot_provider import login_github_copilot
        console.print("[cyan]Starting GitHub Copilot device flow...[/cyan]\n")
        token = login_github_copilot(print_fn=lambda s: console.print(s))
        console.print(f"[green]✓ Authenticated with GitHub Copilot[/green]  [dim]{token.account_id or 'GitHub'}[/dim]")
    except Exception as e:
        console.print(f"[red]Authentication error: {e}[/red]")
        raise typer.Exit(1)

def _logout_openai_codex() -> None:
    try:
        provider_config = cast(_OAuthProviderConfig, _required_module_attribute("oauth_cli_kit.providers", "OPENAI_CODEX_PROVIDER"))
        storage_factory = cast(_FileTokenStorageFactory, _required_module_attribute("oauth_cli_kit.storage", "FileTokenStorage"))
    except ImportError:
        console.print(f"[red]{OAUTH_CLI_KIT_MISSING_MESSAGE}[/red]")
        raise typer.Exit(1)
    _delete_oauth_files(storage_factory(token_filename=provider_config.token_filename).get_token_path(), _PROVIDER_DISPLAY["openai_codex"])

def _logout_xai_grok() -> None:
    from nanobot.providers.xai_oauth import get_xai_oauth_storage_path, logout_xai_oauth
    if logout_xai_oauth():
        console.print(f"[green]✓ Logged out from {_PROVIDER_DISPLAY['xai_grok']}[/green]")
        console.print(f"[dim]Removed: {get_xai_oauth_storage_path()}[/dim]")
    else:
        console.print(f"[yellow]! No local OAuth credentials found for {_PROVIDER_DISPLAY['xai_grok']}[/yellow]")

def _logout_github_copilot() -> None:
    try:
        from nanobot.providers.github_copilot_provider import get_storage
    except ImportError:
        console.print(f"[red]{OAUTH_CLI_KIT_MISSING_MESSAGE}[/red]")
        raise typer.Exit(1)
    _delete_oauth_files(get_storage().get_token_path(), _PROVIDER_DISPLAY["github_copilot"])
_LOGIN_HANDLERS: dict[str, Callable[[], None]] = {"openai_codex": _login_openai_codex,
    "xai_grok": _login_xai_grok, "github_copilot": _login_github_copilot}
_LOGOUT_HANDLERS: dict[str, Callable[[], None]] = {"openai_codex": _logout_openai_codex,
    "xai_grok": _logout_xai_grok, "github_copilot": _logout_github_copilot}
