import os
import re
import shutil
import sys
import time
import webbrowser
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, BinaryIO, cast

import typer
from pydantic import ValidationError
from rich.console import Console
from rich.markup import escape
from rich.text import Text

from nanobot.cli.runtime_config import (
    _print_config_error,
    _print_model_setup_steps,
    _print_runtime_config_validation_error,
    _provider_setup_error,
    _validate_session_storage,
)
from nanobot.config.schema import Config, DebounceConfig
from nanobot.config.selectors import require_home_selectors
from nanobot.utils.network_address import local_connect_host, local_url_authority
from nanobot.webui.build import (
    BuildMode,
    WebUIBuildError,
    ensure_webui_bundle,
    inspect_webui_bundle,
)

if TYPE_CHECKING:
    from filelock import BaseFileLock

    from nanobot.gateway.runtime import GatewayInstance, GatewayRuntime, GatewayWebUI

__all__ = [
    "PreparedGatewayProfile",
    "home_setup_lock",
    "prepare_local_gateway_profile",
    "_attach_to_background_gateway",
    "_confirm_webui_action",
    "_ensure_local_webui_channel",
    "_gateway_health_bind_note",
    "_gateway_health_ready",
    "_gateway_health_url",
    "_gateway_instance_command",
    "_launch_browser",
    "_local_http_url",
    "_open_webui_browser",
    "_prepare_webui_bundle_for_gateway",
    "_print_foreground_port_conflict",
    "_print_webui_ready",
    "_ready_home_webui",
    "_release_stops_gateway",
    "_resolve_webui_config_path",
    "_start_gateway_log_cursor",
    "_tcp_endpoint_reachable",
    "_validate_gateway_startup",
    "_wait_for_webui",
    "_warn_webui_bind_scope",
    "_webui_browser_url",
    "webui_bootstrap_secret",
    "_webui_build_mode_for_interactive",
    "_webui_channel_enabled",
    "_webui_config_dict",
    "_webui_display_url",
    "_webui_endpoint_reachable",
]

console = Console()

_TEXT_ONLY_BROWSERS = frozenset({"elinks", "links", "links2", "lynx", "w3m"})


def _launch_browser(url: str) -> bool:
    if sys.platform == "darwin":
        return _launch_macos_browser(url)
    if sys.platform == "win32" or _use_wsl_browser():
        from nanobot.cli.windows_browser import launch_browser

        return launch_browser(url)
    return _launch_unix_browser(url)


def _use_wsl_browser() -> bool:
    return (
        sys.platform == "linux" and bool(os.environ.get("WSL_DISTRO_NAME"))
        and not os.environ.get("BROWSER")
    )


def _launch_unix_browser(url: str) -> bool:
    try:
        webbrowser.get()
    except webbrowser.Error:
        return False
    # get() initializes the stdlib's BROWSER-first ordering. Its public API
    # exposes only the first controller, so read the complete registered order.
    choices: list[str] = getattr(webbrowser, "_tryorder")
    for choice in choices:
        browser = webbrowser.get(choice)
        if isinstance(browser, webbrowser.GenericBrowser):
            # gio, xdg-open, and BROWSER command templates inherit this class.
            # BackgroundBrowser.open only polls once and inherits our stderr.
            command = [browser.name, *(arg.replace("%s", url) for arg in browser.args)]
            sys.audit("webbrowser.open", url)
            if _launch_browser_command(command):
                return True
        elif browser.open(url, new=2, autoraise=True):
            # Native Unix controllers already isolate their subprocess output.
            return True
    return False


def _launch_browser_command(command: list[str]) -> bool:
    import subprocess
    import threading

    try:
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True,
        )
    except OSError:
        return False
    try:
        return process.wait(timeout=5) == 0
    except subprocess.TimeoutExpired:
        # A direct browser command can stay alive for the whole browsing session.
        threading.Thread(target=process.wait, daemon=True).start()
        return True


def _text_only_browser_name() -> str | None:
    if sys.platform in {"darwin", "win32"} or _use_wsl_browser():
        return None

    try:
        browser = webbrowser.get()
    except webbrowser.Error:
        return None

    command = str(getattr(browser, "name", "") or "").strip()
    if not command:
        return None

    import shlex

    try:
        executable = Path(shlex.split(command)[0])
    except (IndexError, ValueError):
        return None

    names = {executable.name.lower()}
    resolved_executable = Path(shutil.which(str(executable)) or executable)
    try:
        names.add(resolved_executable.resolve(strict=False).name.lower())
    except OSError:
        pass
    return next((name for name in names if name in _TEXT_ONLY_BROWSERS), None)


def _launch_macos_browser(url: str) -> bool:
    """Deliver URLs through Launch Services, never a credential-bearing argv."""
    import ctypes

    try:
        foundation = ctypes.CDLL(
            "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
        )
        services = ctypes.CDLL("/System/Library/Frameworks/CoreServices.framework/CoreServices")
        foundation.CFURLCreateWithBytes.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32, ctypes.c_void_p,
        ]
        foundation.CFURLCreateWithBytes.restype = ctypes.c_void_p
        foundation.CFRelease.argtypes = [ctypes.c_void_p]
        foundation.CFRelease.restype = None
        services.LSOpenCFURLRef.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        services.LSOpenCFURLRef.restype = ctypes.c_int32
        encoded = url.encode("utf-8")
        url_ref = foundation.CFURLCreateWithBytes(None, encoded, len(encoded), 0x08000100, None)
        if not url_ref:
            return False
        try:
            # HTTP URLs reach the preferred browser in a GURL Apple event, not
            # through `open <url>` or a BROWSER command's process arguments.
            return services.LSOpenCFURLRef(url_ref, None) == 0
        finally:
            foundation.CFRelease(url_ref)
    except (OSError, AttributeError, UnicodeError):
        # Callers may display exception text. Keep URLs out of error output and
        # never retry with a subprocess/controller that can expose credentials.
        return False


def _confirm_webui_action(message: str, *, yes: bool) -> None:
    if yes:
        return
    if not _cli_can_prompt():
        console.print(
            "[red]Error: WebUI setup needs confirmation. Re-run with --yes or use "
            "`nanobot onboard --wizard`.[/red]"
        )
        raise typer.Exit(1)
    if not typer.confirm(message, default=True):
        console.print("[yellow]WebUI setup cancelled.[/yellow]")
        raise typer.Exit(1)


def _cli_can_prompt() -> bool:
    try:
        return sys.stdin.isatty()
    except Exception:
        return False


def _webui_build_mode_for_interactive(*, yes: bool = False) -> BuildMode:
    if yes:
        return "auto"
    return "prompt" if _cli_can_prompt() else "warn"


def _resolve_webui_config_path(config: str | None) -> Path:
    from nanobot.config.loader import get_config_path, set_config_path

    if not config:
        return get_config_path()
    config_path = Path(config).expanduser().resolve(strict=False)
    set_config_path(config_path)
    return config_path


def _webui_config_dict(config: Config) -> dict[str, Any]:
    from nanobot.channels.websocket.runtime import WebSocketConfig

    current: Any = getattr(config.channels, "websocket", None) or {}
    model = WebSocketConfig.model_validate(current)
    return model.model_dump(by_alias=True, exclude_none=True)


def _webui_channel_enabled(config: Config) -> bool:
    from nanobot.channels.websocket.runtime import WebSocketConfig

    current: Any = getattr(config.channels, "websocket", None) or {}
    return bool(WebSocketConfig.model_validate(current).enabled)


def _validate_gateway_startup(config: Config) -> str | None:
    from nanobot.config.loader import get_config_path

    config_path = get_config_path()
    try:
        webui_config = _webui_config_dict(config)
    except ValidationError as exc:
        retry_command = f'nanobot gateway --config "{config_path}"'
        _print_runtime_config_validation_error(
            exc,
            config_path=config_path,
            summary="Gateway configuration is invalid.",
            path_prefix=("channels", "websocket"),
            retry_command=retry_command,
        )
        raise typer.Exit(1) from exc

    provider_error = _provider_setup_error(config)
    if not provider_error:
        return None

    if bool(webui_config["enabled"]):
        console.print(
            Text(f"Provider/model setup is incomplete: {provider_error}", style="yellow")
        )
        console.print(
            "Gateway will start so you can configure a provider and model "
            "in WebUI Settings → Models."
        )
        browser_url = _webui_browser_url(config)
        webui_url = browser_url.split("/#/", 1)[0]
        console.print(Text(f"WebUI: {webui_url}", style="cyan"))
        if browser_url != webui_url:
            secret_key = (
                "tokenIssueSecret"
                if str(webui_config.get("tokenIssueSecret") or "").strip()
                else "token"
            )
            console.print(
                Text(
                    f"If prompted, enter the WebUI password from "
                    f"channels.websocket.{secret_key} in {config_path}.",
                    style="dim",
                )
            )
        return provider_error

    console.print(Text(f"Gateway cannot start: {provider_error}", style="red"))
    console.print("Complete provider/model setup:")
    _print_model_setup_steps(config_path)
    raise typer.Exit(1)


def _prepare_webui_bundle_for_gateway(
    config: Config,
    *,
    mode: BuildMode,
    webui_static_dist: bool = True,
) -> None:
    if not webui_static_dist or not _webui_channel_enabled(config):
        return

    def _print(message: str) -> None:
        console.print(f"[yellow]{escape(message)}[/yellow]")

    def _confirm(message: str) -> bool:
        return typer.confirm(message, default=True)

    try:
        # Interactive WebUI commands keep source and bundle in lockstep.
        # Warn-only gateway startup must not block on a frontend build.
        if mode not in {"skip", "warn"} and inspect_webui_bundle().source_available:
            mode = "auto"
        ensure_webui_bundle(
            mode=mode,
            confirm=_confirm if mode == "prompt" else None,
            output=_print,
        )
    except WebUIBuildError as exc:
        if mode == "warn":
            console.print(f"[yellow]Warning: {escape(str(exc))}[/yellow]")
            return
        console.print(f"[red]Error: {escape(str(exc))}[/red]")
        raise typer.Exit(1) from exc


def _ready_home_webui(runtime: "GatewayRuntime", instance: "GatewayInstance") -> "GatewayWebUI | None":
    """Check the verified owner's selectors again; the gateway may have changed during startup."""
    assert instance.home is not None
    endpoint = runtime.wait_for_home_webui()
    if endpoint is not None:
        require_home_selectors(instance.home, instance.config_path, instance.workspace,
                               (endpoint.config_path, endpoint.workspace))
    return endpoint


def _local_http_url(host: str, port: int) -> str:
    return f"http://{local_url_authority(host, port)}"


def _gateway_health_url(host: str, port: int) -> str:
    return f"{_local_http_url(host, port)}/health"


def _gateway_health_bind_note(host: str) -> str:
    # The network guard loads httpx; keep that cost out of every CLI command.
    from nanobot.security.network import is_loopback_host

    return "" if is_loopback_host(host) else f" [dim](listening on {host})[/dim]"


def webui_bootstrap_secret(config: Config) -> str:
    """Return the shared local bootstrap credential for WebUI protocol clients."""
    ws_cfg = _webui_config_dict(config)
    return str(ws_cfg.get("tokenIssueSecret") or ws_cfg.get("token") or "").strip()


def _webui_browser_url(config: Config, *, host: str | None = None, port: int | None = None) -> str:
    from urllib.parse import quote

    ws_cfg = _webui_config_dict(config)
    host = host or str(ws_cfg.get("host") or "127.0.0.1")
    port = port or int(ws_cfg.get("port") or 8765)
    base_url = _local_http_url(host, port)
    secret = webui_bootstrap_secret(config)
    if not secret:
        return base_url
    return f"{base_url}/#/?bootstrapSecret={quote(secret, safe='')}"


def _webui_display_url(url: str) -> str:
    return url.split("#", 1)[0].rstrip("/")


def _ensure_local_webui_channel(
    config: Config,
    *,
    port: int | None,
    yes: bool,
) -> bool:
    from nanobot.channels.websocket.runtime import WebSocketConfig

    current: Any = getattr(config.channels, "websocket", None) or {}
    model = WebSocketConfig.model_validate(current)
    changed = False

    needs_enable = not model.enabled
    needs_port = port is not None and model.port != port
    needs_secret = not model.token_issue_secret.strip() and not model.token.strip()
    if not needs_enable and not needs_port and not needs_secret:
        return False

    _confirm_webui_action("Set up WebUI?", yes=yes)

    if not model.enabled:
        model.enabled = True
        changed = True
    raw_host: object = (
        cast(dict[str, Any], current).get("host")
        if isinstance(current, dict)
        else getattr(current, "host", None)
    )
    has_explicit_host = isinstance(raw_host, str) and bool(raw_host.strip())
    if not has_explicit_host and model.host != "127.0.0.1":
        model.host = "127.0.0.1"
        changed = True
    if port is not None and model.port != port:
        model.port = port
        changed = True
    if not model.websocket_requires_token:
        model.websocket_requires_token = True
        changed = True
    if needs_secret:
        import secrets

        model.token_issue_secret = secrets.token_urlsafe(32)
        changed = True

    # WebSocketConfig owns transport settings only. Preserve explicit overrides
    # without pinning inherited gateway defaults in the saved channel.
    debounce = DebounceConfig.model_validate(current, from_attributes=True)
    section = model.model_dump(by_alias=True, exclude_none=True)
    section.update(debounce.model_dump(by_alias=True, exclude_unset=True))
    setattr(config.channels, "websocket", section)
    return changed


def _warn_webui_bind_scope(config: Config) -> None:
    ws_cfg = _webui_config_dict(config)
    host = str(ws_cfg.get("host") or "127.0.0.1")
    if host in {"127.0.0.1", "localhost", "::1"}:
        return
    console.print(
        "[yellow]Warning: WebUI is configured to bind outside localhost. "
        "Keep tokenIssueSecret set and use this only on trusted networks.[/yellow]"
    )


def _wait_for_webui(url: str, *, timeout_s: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if _webui_endpoint_reachable(url, timeout_s=0.2):
            return True
        time.sleep(0.1)
    return False


def _tcp_endpoint_reachable(host: str, port: int, *, timeout_s: float = 0.25) -> bool:
    import socket

    try:
        with socket.create_connection((local_connect_host(host), port), timeout=timeout_s):
            return True
    except OSError:
        return False


def _gateway_health_ready(
    host: str,
    port: int,
    *,
    timeout_s: float = 0.4,
    expected_instance_id: str | None = None,
) -> bool:
    import http.client
    import json
    from typing import cast

    connection = http.client.HTTPConnection(local_connect_host(host), port, timeout=timeout_s)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        body = response.read(4097)
    except (OSError, http.client.HTTPException, TimeoutError, ValueError):
        return False
    finally:
        connection.close()

    if response.status != 200 or len(body) > 4096:
        return False
    try:
        raw_payload = cast(object, json.loads(body.decode("utf-8")))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(raw_payload, dict):
        return False
    payload = cast(dict[str, object], raw_payload)
    if payload.get("status") != "ok":
        return False
    if expected_instance_id is not None:
        raw_runtime = payload.get("runtime")
        runtime = cast(dict[str, object], raw_runtime) if isinstance(raw_runtime, dict) else None
        instance_id = runtime.get("instance_id") if runtime is not None else None
        if isinstance(instance_id, str) and instance_id != expected_instance_id:
            return False
    return True


def _webui_endpoint_reachable(url: str, *, timeout_s: float = 0.25) -> bool:
    from urllib.parse import urlparse

    parsed = urlparse(url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return _tcp_endpoint_reachable(host, port, timeout_s=timeout_s)


def _print_foreground_port_conflict(
    *,
    webui_url: str,
    gateway_host: str,
    gateway_port: int,
    webui_port_taken: bool | None = None,
    gateway_port_taken: bool | None = None,
    existing_nanobot_gateway: bool | None = None,
) -> None:
    from urllib.parse import urlparse

    webui_display = _webui_display_url(webui_url)
    parsed_webui = urlparse(webui_display)
    webui_port = parsed_webui.port or (443 if parsed_webui.scheme == "https" else 80)
    health_url = _gateway_health_url(gateway_host, gateway_port)

    both_unspecified = webui_port_taken is None and gateway_port_taken is None
    webui_busy = True if both_unspecified else bool(webui_port_taken)
    gateway_busy = True if both_unspecified else bool(gateway_port_taken)

    if webui_busy and gateway_busy:
        console.print(
            f"[red]Cannot open this WebUI: address is already in use on "
            f"WebUI port {webui_port} and Gateway health port {gateway_port}.[/red]"
        )
    elif webui_busy:
        console.print(
            f"[red]Cannot open this WebUI: WebUI port {webui_port} address is already in use.[/red]"
        )
    else:
        console.print(
            f"[red]Cannot open this WebUI: Gateway health port {gateway_port} address is already in use.[/red]"
        )
    console.print()
    console.print(
        Text(
            f"WebUI Endpoint: {webui_display}" + (" (in use)" if webui_busy else ""),
            style="cyan" if webui_busy else "dim",
        ),
        soft_wrap=True,
    )
    console.print(
        Text(
            f"Health Endpoint: {health_url}" + (" (in use)" if gateway_busy else ""),
            style="cyan" if gateway_busy else "dim",
        ),
        soft_wrap=True,
    )
    console.print()
    if webui_busy and gateway_busy:
        if existing_nanobot_gateway:
            console.print(
                "Another nanobot instance is already running on these ports. "
                "Stop it from the terminal where you started it."
            )
        else:
            console.print(
                f"Another process is already listening on ports {webui_port} and {gateway_port}."
            )
        console.print(
            "To run another instance, choose unused ports with "
            "[cyan]--port[/cyan] (WebUI) and [cyan]--gateway-port[/cyan] (Gateway health)."
        )
    elif webui_busy:
        console.print(f"Another process is already listening on WebUI port {webui_port}.")
        console.print(
            "Stop that process, or choose another WebUI port with [cyan]--port[/cyan]."
        )
    else:
        if existing_nanobot_gateway:
            console.print(
                f"Another nanobot gateway is already listening on health port {gateway_port}. "
                "Stop it from the terminal where you started it."
            )
            console.print(
                "To run another instance, choose another Gateway health port with "
                "[cyan]--gateway-port[/cyan]."
            )
        else:
            console.print(
                f"Another process is already listening on Gateway health port {gateway_port}."
            )
            console.print(
                "Stop that process, or choose another Gateway health port with "
                "[cyan]--gateway-port[/cyan]."
            )


def _open_webui_browser(url: str, *, wait: bool = True) -> bool:
    if wait:
        _wait_for_webui(url)
    text_browser = _text_only_browser_name()
    if text_browser:
        console.print(
            f"[yellow]The configured browser ({escape(text_browser)}) cannot run the WebUI "
            "because it does not support JavaScript.[/yellow]"
        )
        return False
    try:
        if _launch_browser(url):
            return True
    except Exception:
        pass
    console.print(
        "[yellow]Could not open a browser automatically. Open the link above.[/yellow]"
    )
    return False


def _print_webui_ready(
    config: Config,
    config_path: Path,
    url: str,
    *,
    workspace: str | None,
    dev: bool,
    managed: bool,
    provider_error: str | None = None,
    detached: bool = False,
    stops_on_exit: bool | None = None,
) -> None:
    ws_cfg = _webui_config_dict(config)
    console.print()
    console.print("[bold green]WebUI ready[/bold green]" + (" [dim](development)[/dim]" if dev else ""))
    console.print()
    console.print("Open in your browser:")
    # Terminal wrapping keeps this one copyable line, including in narrow panes.
    console.print(url, style="cyan", markup=False, highlight=False, soft_wrap=True)
    if webui_bootstrap_secret(config):
        console.print("[dim]This link signs you in. Do not share it.[/dim]")
        console.print(Text(f"Page: {_webui_display_url(url)}", style="dim"), soft_wrap=True)
    elif ws_cfg.get("trustedProxyAuth"):
        console.print("Sign in through your configured trusted proxy.")
    if provider_error:
        console.print()
        console.print("[bold]Next step[/bold]")
        if config.get_provider_name():
            console.print(Text(f"Model setup is incomplete:\n{provider_error}", style="yellow"))
        console.print("Choose a provider and model:")
        console.print("WebUI Settings → Models.", style="bold")
    console.print()
    console.print(Text(f"Config: {config_path}", style="dim"), soft_wrap=True)
    console.print()
    log_command = _gateway_instance_command("logs", config_path=config_path, workspace=workspace)
    console.print(Text(f"Logs: {log_command}", style="dim"), soft_wrap=True)
    if detached:
        stop_command = _gateway_instance_command("stop", config_path=config_path, workspace=workspace)
        lifecycle = "Running in the background. Closing the browser or terminal does not stop nanobot.\n"
        lifecycle += f"Stop nanobot: {stop_command}"
    elif managed:
        if stops_on_exit is False:
            lifecycle = "Gateway is running in the background.\n"
            lifecycle += (
                "Ctrl+C stops development mode and detaches (gateway keeps running)."
                if dev
                else "Press Ctrl+C to detach (gateway keeps running)."
            )
        else:
            lifecycle = "Keep this terminal open while using WebUI.\n"
            lifecycle += (
                "Ctrl+C stops development mode and the gateway."
                if dev
                else "Press Ctrl+C to stop WebUI and the gateway."
            )
    else:
        lifecycle = "WebUI is already running. To stop it, use the terminal where it was started."
        if dev:
            lifecycle += "\nCtrl+C stops development mode."
    console.print()
    console.print(Text(lifecycle, style="dim"), soft_wrap=True)
    console.print()


_LOG_ANCHOR_BYTES = 64


@dataclass
class _GatewayLogCursor:
    offset: int = 0
    identity: tuple[int, int] | None = None
    anchor: bytes = b""
    pending: bytes = b""


def _log_anchor(handle: BinaryIO, offset: int) -> bytes:
    size = min(offset, _LOG_ANCHOR_BYTES)
    handle.seek(offset - size)
    return handle.read(size)


def _start_gateway_log_cursor(log_path: Path) -> _GatewayLogCursor:
    try:
        with log_path.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            offset = stat.st_size
            return _GatewayLogCursor(
                offset=offset,
                identity=(stat.st_dev, stat.st_ino),
                anchor=_log_anchor(handle, offset),
            )
    except OSError:
        return _GatewayLogCursor()


def _read_new_gateway_logs(
    log_path: Path,
    cursor: _GatewayLogCursor,
    *,
    flush: bool = False,
) -> list[str]:
    try:
        with log_path.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            identity = (stat.st_dev, stat.st_ino)
            reset = cursor.identity != identity or stat.st_size < cursor.offset
            if not reset and cursor.offset:
                reset = _log_anchor(handle, cursor.offset) != cursor.anchor
            if reset:
                cursor.offset = 0
                cursor.pending = b""

            handle.seek(cursor.offset)
            chunk = handle.read()
            cursor.offset = handle.tell()
            cursor.identity = identity
            cursor.anchor = _log_anchor(handle, cursor.offset)
    except OSError:
        return []

    parts = (cursor.pending + chunk).split(b"\n")
    cursor.pending = parts.pop()
    if flush and cursor.pending:
        parts.append(cursor.pending)
        cursor.pending = b""
    return [part.removesuffix(b"\r").decode("utf-8", errors="replace") for part in parts]


def _release_stops_gateway(status: object) -> bool:
    return (
        getattr(status, "lifetime", None) == "on_demand"
        and getattr(status, "clients", 0) <= 1
    )


def _attach_to_background_gateway(
    runtime: "GatewayRuntime",
    *,
    log_cursor: _GatewayLogCursor | None = None,
    poll_hook: Callable[[], None] | None = None,
    sleep: Callable[[float], None] = time.sleep,
    stops_gateway_on_exit: bool | None = None,
) -> None:
    status = runtime.status()
    log_path = status.log_path
    cursor = log_cursor or _start_gateway_log_cursor(log_path)
    show_detail = False

    def print_logs(*, flush: bool = False) -> None:
        nonlocal show_detail
        for line in _read_new_gateway_logs(log_path, cursor, flush=flush):
            match = re.match(r"^\S+ \| (TRACE|DEBUG|INFO|SUCCESS|WARNING|ERROR|CRITICAL)\s+\|", line)
            if match:
                show_detail = match[1] in {"WARNING", "ERROR", "CRITICAL"}
            elif re.search(r"\b(?:\w*Warning:|WARNING:|ERROR:|CRITICAL:|Traceback \()", line):
                show_detail = True
            if not show_detail:
                continue
            style = "yellow" if match and match[1] == "WARNING" else None
            if match and match[1] in {"ERROR", "CRITICAL"}:
                style = "red"
            console.print(line, style=style, markup=False, highlight=False)

    try:
        while status.running:
            print_logs()
            if poll_hook is not None:
                poll_hook()
            sleep(0.5)
            status = runtime.status()
    except KeyboardInterrupt:
        print_logs(flush=True)
        live_status = runtime.status()
        stops_gateway = (
            _release_stops_gateway(live_status)
            if getattr(live_status, "lifetime", None) is not None
            else bool(stops_gateway_on_exit)
        )
        if stops_gateway:
            console.print("\n[dim]Stopping WebUI and gateway…[/dim]")
        else:
            console.print(
                "\n[dim]WebUI launcher detached. Gateway continues running in the background.[/dim]"
            )
        return

    print_logs(flush=True)
    console.print("[yellow]Gateway stopped.[/yellow]")


def _nanobot_cli_prefix() -> list[str]:
    """Return a directly runnable CLI prefix, avoiding bare `nanobot` when off PATH."""
    if shutil.which("nanobot"):
        return ["nanobot"]
    executable = Path(sys.executable)
    script_name = "nanobot.exe" if sys.platform == "win32" else "nanobot"
    sibling = executable.parent / script_name
    if sibling.is_file() and (sys.platform == "win32" or os.access(sibling, os.X_OK)):
        return [str(sibling)]
    return [str(executable), "-m", "nanobot"]


def _format_cli_command(parts: list[str]) -> str:
    if sys.platform == "win32":
        import subprocess

        return subprocess.list2cmdline(parts)
    import shlex

    return shlex.join(parts)


def _gateway_instance_command(
    subcommand: str,
    *,
    config_path: Path,
    workspace: str | None,
) -> str:
    from nanobot.config.home import get_selected_home_path

    cli_prefix = _nanobot_cli_prefix()
    home = get_selected_home_path()
    if home is not None:
        return _format_cli_command([*cli_prefix, "--home", str(home), "gateway", subcommand])
    parts = [*cli_prefix, "gateway", subcommand, "--config", str(config_path)]
    if workspace:
        workspace_path = str(Path(workspace).expanduser().resolve(strict=False))
        parts.extend(["--workspace", workspace_path])
    return _format_cli_command(parts)


@dataclass(frozen=True)
class PreparedGatewayProfile:
    """Validated, persisted local gateway profile shared by WebUI, TUI, and onboarding."""

    runtime_config: Config
    created_config: bool
    provider_error: str | None
    webui_url: str
    changed_webui: bool


def home_setup_lock(runtime: "GatewayRuntime") -> "BaseFileLock":
    """Return the shared lock serializing first-run setup for a named ``--home``."""
    from filelock import FileLock

    runtime.paths.state_path.parent.mkdir(parents=True, exist_ok=True)
    return FileLock(str(runtime.paths.state_path) + ".webui.lock")


def prepare_local_gateway_profile(
    config_path: Path,
    *,
    workspace: str | None = None,
    home: Path | None = None,
    port: int | None = None,
    persist_workspace: bool = False,
    yes: bool = True,
    confirm_create_message: str | None = None,
    retry_subcommand: str = "webui",
    warn_bind_scope: bool = False,
    save_on_provider_error: bool = False,
    sync_templates_silent: bool = True,
    sync_templates: Callable[..., Any] | None = None,
    workspace_resolver: Callable[[str | Path], Path] | None = None,
) -> PreparedGatewayProfile:
    """Ensure config.json, local WebSocket channel, and workspace templates are ready."""
    import shlex

    from nanobot.config.errors import ConfigLoadError
    from nanobot.config.loader import load_config_for_setup, resolve_config_env_vars, save_config
    from nanobot.config.paths import get_workspace_path
    from nanobot.utils.helpers import sync_workspace_templates

    if confirm_create_message and not config_path.exists():
        _confirm_webui_action(confirm_create_message, yes=yes)

    try:
        setup_config, created_config = load_config_for_setup(config_path)
    except ConfigLoadError as exc:
        _print_config_error(exc)
        raise typer.Exit(1) from exc

    if workspace and persist_workspace:
        setup_config.agents.defaults.workspace = workspace

    def resolve_for_launch() -> Config:
        launch_config = setup_config.model_copy(deep=True)
        if workspace:
            launch_config.agents.defaults.workspace = workspace
        return resolve_config_env_vars(launch_config, config_path=config_path)

    try:
        resolved_setup_config = resolve_for_launch()
    except ValueError as exc:
        _print_config_error(exc)
        raise typer.Exit(1) from exc

    _validate_session_storage(resolved_setup_config, workspace_override=workspace)
    provider_error = _provider_setup_error(resolved_setup_config)

    try:
        changed_webui = _ensure_local_webui_channel(
            setup_config,
            port=port if home is None else None,
            yes=yes or created_config,
        )
        resolved_webui_config = resolve_for_launch()
        if warn_bind_scope:
            _warn_webui_bind_scope(resolved_webui_config)
        webui_url = _webui_browser_url(resolved_webui_config)
    except ValidationError as exc:
        if home is not None:
            retry_parts = ["nanobot", "--home", str(home), retry_subcommand]
            if config_path != home / "config.json":
                retry_parts.extend(["--config", str(config_path)])
            retry_command = shlex.join(retry_parts)
        else:
            retry_command = f'nanobot {retry_subcommand} --config "{config_path}"'
        _print_runtime_config_validation_error(
            exc,
            config_path=config_path,
            summary="WebUI configuration is invalid.",
            path_prefix=("channels", "websocket"),
            retry_command=retry_command,
        )
        raise typer.Exit(1) from exc
    except ValueError as exc:
        console.print(f"[red]Error: invalid WebUI channel config: {exc}[/red]")
        raise typer.Exit(1) from exc

    if created_config or changed_webui or persist_workspace or (save_on_provider_error and provider_error):
        save_config(setup_config, config_path)

    resolve_ws = workspace_resolver if workspace_resolver is not None else get_workspace_path
    workspace_path = resolve_ws(workspace or setup_config.workspace_path)
    workspace_path.mkdir(parents=True, exist_ok=True)
    sync_fn = sync_templates if sync_templates is not None else sync_workspace_templates
    sync_fn(workspace_path, silent=sync_templates_silent)

    return PreparedGatewayProfile(
        runtime_config=resolved_webui_config,
        created_config=created_config,
        provider_error=provider_error,
        webui_url=webui_url,
        changed_webui=changed_webui,
    )
