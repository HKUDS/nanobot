"""CLI commands for pairing and managing native mobile clients."""

from __future__ import annotations

import datetime
import shutil
import sys
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from time import sleep, time
from typing import TYPE_CHECKING, Annotated

import typer

if TYPE_CHECKING:
    from nanobot.webui.mobile_pairing import (
        MobileDeviceStore,
        MobileDeviceSummary,
        PairingStartResult,
    )

app = typer.Typer(description="Pair and manage mobile clients connecting to this gateway.")


def _resolve_config_path(config: str | None) -> Path:
    from nanobot.config.loader import get_config_path

    if config:
        return Path(config).expanduser().resolve(strict=False)
    return get_config_path().expanduser().resolve(strict=False)


@contextmanager
def _reporting_store_errors() -> Generator[None]:
    from nanobot.webui.mobile_pairing import MobilePairingError

    try:
        yield
    except (MobilePairingError, OSError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(1) from None


def _format_timestamp(epoch: int) -> str:
    if epoch <= 0:
        return "-"
    dt = datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).astimezone()
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _interactive_terminal() -> bool:
    return sys.stdin.isatty() and sys.stdout.isatty()


def _display(text: str) -> str:
    # Phone names come from the pairing client, not the local operator.
    return "".join(c for c in text if c.isprintable()) or "?"


def _platform(device: MobileDeviceSummary) -> str:
    name = device["platform"]
    return {"ios": "iOS", "macos": "macOS"}.get(name, _display(name).capitalize())


def _wait_for_phone(store: MobileDeviceStore, pair: PairingStartResult, no_qr: bool) -> bool:
    """Wait for this invitation only. Return True to issue another after expiry."""
    from nanobot.webui.mobile_pairing import render_terminal_qr

    pair_id = pair["pair_id"]
    try:
        qr = "" if no_qr else render_terminal_qr(pair["pairing_uri"])
        size = shutil.get_terminal_size()
        if qr and (len(qr.partition("\n")[0]) > size.columns or qr.count("\n") + 3 > size.lines):
            typer.echo("Not enough room for the QR code. Paste this code into the app instead.")
            qr = ""
        if qr:
            typer.echo("Scan with nanobot on your phone")
            typer.secho(qr, fg="bright_white", bg="black")
        else:
            typer.echo(f"Pairing code: {pair['pairing_code']}")
        expires = _format_timestamp(pair["expires_at"]).split()[-1]
        typer.echo(f"Waiting for phone · Expires at {expires} · Ctrl+C to cancel")
        version = None
        confirmed = False
        while True:
            current = store.file_version()
            if current != version or time() >= pair["expires_at"]:
                devices, pending = store.snapshot()
                item = next((p for p in pending if p["pair_id"] == pair_id), None)
                if not item:
                    break
                phone = item.get("phone")
                if phone and not confirmed:
                    name = _display(phone["name"])
                    if not typer.confirm(f"Allow {name} ({phone['platform']}) to access nanobot?", default=False):
                        store.cancel_pair(pair_id)
                        typer.echo("Pairing cancelled.")
                        return False
                    store.approve_pair(pair_id)
                    confirmed = True
                version = current
            sleep(0.5)
    except KeyboardInterrupt:
        if store.cancel_pair(pair_id):
            typer.echo("\nPairing cancelled.")
        raise typer.Exit(130) from None
    except Exception:
        store.cancel_pair(pair_id)
        raise
    for device in devices:
        if device["pair_id"] == pair_id and device["revoked_at"] is None:
            typer.secho(f"Paired {_display(device['name'])} ({_platform(device)})", fg="green")
            return False
    if time() >= pair["expires_at"]:
        if typer.confirm("Code expired. Create a new code?", default=True):
            return True
    else:
        typer.echo("Pairing cancelled.")
    raise typer.Exit(1)


@app.command("pair")
def pair_mobile(
    host: Annotated[str, typer.Option("--host", description="HTTPS URL or direct HTTP URL with a private LAN IP.")] = "",
    ttl: Annotated[int, typer.Option("--ttl", ge=60, le=900, description="Pairing invitation lifetime in seconds.")] = 300,
    label: Annotated[str, typer.Option("--label", description="Optional label for this pairing invitation.")] = "",
    no_qr: Annotated[bool, typer.Option("--no-qr", description="Print a pairing code instead of a QR code.")] = False,
    no_wait: Annotated[bool, typer.Option("--no-wait", description="Print the invitation and exit, as when piping output.")] = False,
    config: Annotated[str | None, typer.Option("-c", "--config", description="Path to nanobot config.json.")] = None,
) -> None:
    """Pair a phone and wait for it to connect. Ctrl+C cancels the invitation."""
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.config.loader import load_config
    from nanobot.webui.mobile_pairing import MobileDeviceStore, mobile_origin, render_terminal_qr

    config_path = _resolve_config_path(config)
    cfg = load_config(config_path)
    ws = WebSocketConfig.model_validate(getattr(cfg.channels, "websocket", None) or {})
    address = host or ws.public_ws_url
    if not address:
        authority = f"[{ws.host}]" if ":" in ws.host else ws.host
        scheme = "https" if ws.ssl_certfile.strip() else "http"
        address = f"{scheme}://{authority}:{ws.port}"
    origin = mobile_origin(address)
    if not origin or (ws.public_ws_url and not mobile_origin(ws.public_ws_url)):
        raise typer.BadParameter("Use --host https://your-host or a private address like http://192.168.1.5:8765.")
    interactive = not no_wait and _interactive_terminal()
    if origin.startswith("http://"):
        typer.echo("HTTP sends credentials and chats without encryption. Only use a trusted LAN.", err=True)
        if interactive and not typer.confirm(f"Continue with {origin}?", default=False):
            return
    store = MobileDeviceStore(config_path.parent / "webui")
    with _reporting_store_errors():
        while True:
            result = store.start_pair(
                label=label,
                ttl_s=ttl,
                public_ws_url=address,
            )
            if not interactive:
                break
            if not _wait_for_phone(store, result, no_qr):
                return

    typer.echo("After scanning, approve the phone in Settings → Devices.")
    if not no_qr:
        typer.echo(render_terminal_qr(result["pairing_uri"]))
        typer.echo("")
    typer.echo(f"Gateway:      {store.gateway_name}")
    typer.echo(f"Address:      {origin}")
    typer.echo(f"Expires at:   {_format_timestamp(result['expires_at'])} (single-use)")
    typer.echo(f"Pairing code: {result['pairing_code']}")
    typer.echo(f"Deep link:    {result['pairing_uri']}")


def _show_devices(devices: list[MobileDeviceSummary], *, numbered: bool = False) -> None:
    from rich.console import Console
    from rich.table import Table
    from rich.text import Text

    table = Table(box=None, pad_edge=False, header_style="bold", padding=(0, 1))
    if numbered:
        table.add_column("#")
    table.add_column("Device")
    table.add_column("Platform")
    table.add_column("Last connected")
    for index, device in enumerate(devices, 1):
        name = _display(device["name"])
        if device["revoked_at"] is not None:
            name += " (revoked)"
        row = [Text(name), Text(_platform(device)), Text(_format_timestamp(device["last_seen_at"]))]
        if numbered:
            row.insert(0, Text(str(index)))
        table.add_row(*row)
    Console().print(table)


@app.command("devices")
def list_devices(
    details: Annotated[bool, typer.Option("--details", description="Include IDs, revoked devices and pending invitations.")] = False,
    config: Annotated[str | None, typer.Option("-c", "--config", description="Path to nanobot config.json.")] = None,
) -> None:
    """List paired mobile devices."""
    from nanobot.webui.mobile_pairing import MobileDeviceStore

    config_path = _resolve_config_path(config)
    store = MobileDeviceStore(config_path.parent / "webui")
    with _reporting_store_errors():
        devices, pending = store.snapshot()
    if _interactive_terminal() and not details:
        active = [device for device in devices if device["revoked_at"] is None]
        if active:
            _show_devices(active)
        else:
            typer.echo("No paired devices. Run 'nanobot mobile pair' to connect a phone.")
        return
    if not devices and not pending:
        typer.echo("No paired mobile devices.")
        return
    if devices:
        for dev in devices:
            status = "revoked" if dev["revoked_at"] is not None else "active"
            model_note = f" ({_display(dev['model'])})" if dev["model"] else ""
            typer.echo(
                f"{dev['device_id']}  [{status}]  {_display(dev['name'])}{model_note}  "
                f"platform={dev['platform']}  last_seen={_format_timestamp(dev['last_seen_at'])}"
            )
    if pending:
        typer.echo(f"\nPending pairings: {len(pending)}")
        for item in pending:
            typer.echo(f"  {item['pair_id']}  expires={_format_timestamp(item['expires_at'])}  label={_display(item['label'])}")


@app.command("revoke")
def revoke_device(
    device_id: Annotated[str | None, typer.Argument(description="Device ID. Omit to choose interactively.")] = None,
    delete: Annotated[bool, typer.Option("--delete", description="Remove the device record completely after revoking.")] = False,
    config: Annotated[str | None, typer.Option("-c", "--config", description="Path to nanobot config.json.")] = None,
) -> None:
    """Revoke a paired mobile device immediately."""
    from nanobot.webui.mobile_pairing import MobileDeviceStore

    config_path = _resolve_config_path(config)
    store = MobileDeviceStore(config_path.parent / "webui")
    with _reporting_store_errors():
        selected_name = ""
        if device_id is None:
            if not _interactive_terminal():
                raise typer.BadParameter("Specify a device ID from 'nanobot mobile devices --details'.")
            devices, _ = store.snapshot()
            choices = [d for d in devices if delete or d["revoked_at"] is None]
            if not choices:
                typer.echo("No paired devices.")
                return
            _show_devices(choices, numbered=True)
            while True:
                index = int(typer.prompt("Choose a device by number", type=int))
                if 1 <= index <= len(choices):
                    break
                typer.echo(f"Choose a number from 1 to {len(choices)}.")
            chosen = choices[index - 1]
            action = "Delete" if delete else "Revoke access for"
            if not typer.confirm(f"{action} {_display(chosen['name'])}? It will need to pair again.", default=False):
                return
            device_id = chosen["device_id"]
            selected_name = _display(chosen["name"])
        if delete:
            removed = store.delete_device(device_id)
            if not removed:
                typer.echo(f"Device not found: {device_id}", err=True)
                raise typer.Exit(1)
            typer.echo(f"Deleted {selected_name}." if selected_name else f"Deleted mobile device {device_id}.")
        else:
            dev = store.revoke_device(device_id)
            if selected_name:
                typer.echo(f"Revoked access for {selected_name}.")
            else:
                typer.echo(f"Revoked mobile device {dev['device_id']} ({_display(dev['name'])}).")
