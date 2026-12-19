"""CLI commands for pairing and managing native mobile clients over LAN."""

from __future__ import annotations

import datetime
import socket
from pathlib import Path
from typing import Annotated, Any

import typer

from nanobot.config.loader import get_config_path, load_config, save_config
from nanobot.webui.http_utils import is_loopback_host
from nanobot.webui.mobile_pairing import (
    MobileDeviceStore,
    MobilePairingError,
    render_terminal_qr,
)

app = typer.Typer(help="Pair and manage mobile clients connecting to this gateway over LAN.")


def _resolve_config_path(config: str | None) -> Path:
    if config:
        return Path(config).expanduser().resolve(strict=False)
    return get_config_path().expanduser().resolve(strict=False)


def _load_ws_config(config_path: Path):
    from nanobot.channels.websocket.runtime import WebSocketConfig

    cfg = load_config(config_path)
    raw: Any = getattr(cfg.channels, "websocket", None) or {}
    return cfg, WebSocketConfig.model_validate(raw)


def _format_timestamp(epoch: int) -> str:
    if epoch <= 0:
        return "-"
    dt = datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).astimezone()
    return dt.strftime("%Y-%m-%d %H:%M:%S")


@app.command("pair")
def pair_mobile(
    host: Annotated[
        list[str] | None,
        typer.Option("--host", help="Override or add LAN host/IP to embed in the QR code (repeatable)."),
    ] = None,
    ttl: Annotated[int, typer.Option("--ttl", min=60, max=900, help="Pairing invitation lifetime in seconds.")] = 300,
    label: Annotated[str, typer.Option("--label", help="Optional label for this pairing invitation.")] = "",
    enable_lan: Annotated[
        bool,
        typer.Option("--enable-lan", help="Update channels.websocket.host to 0.0.0.0 if currently loopback-only."),
    ] = False,
    no_qr: Annotated[bool, typer.Option("--no-qr", help="Skip printing the terminal QR code.")] = False,
    config: Annotated[str | None, typer.Option("-c", "--config", help="Path to nanobot config.json.")] = None,
) -> None:
    """Create a one-time LAN QR pairing code for the nanobot mobile app."""
    config_path = _resolve_config_path(config)
    cfg, ws_cfg = _load_ws_config(config_path)
    lan_updated = False
    if enable_lan and is_loopback_host(ws_cfg.host):
        dumped = ws_cfg.model_dump(by_alias=True, exclude_none=True)
        dumped["host"] = "0.0.0.0"
        dumped["enabled"] = True
        setattr(cfg.channels, "websocket", dumped)
        save_config(cfg, config_path)
        ws_cfg.host = "0.0.0.0"
        lan_updated = True

    store = MobileDeviceStore(config_path.parent / "webui")
    scheme = "https" if ws_cfg.ssl_certfile.strip() else "http"
    result = store.start_pair(
        label=label,
        ttl_s=ttl,
        listening_host=ws_cfg.host,
        port=ws_cfg.port,
        scheme=scheme,
        public_ws_url=ws_cfg.public_ws_url,
        override_hosts=host,
        gateway_name=socket.gethostname() or "nanobot",
    )

    if lan_updated:
        typer.echo(f"Updated channels.websocket.host to 0.0.0.0 in {config_path}. Restart nanobot gateway to apply.")
    elif not result["lan_reachable"]:
        typer.echo(
            "Note: channels.websocket.host is currently loopback-only "
            f"({ws_cfg.host}). Run with --enable-lan (or set host to 0.0.0.0) and restart "
            "nanobot gateway so phones on your LAN can reach it."
        )

    typer.echo("")
    if not no_qr:
        typer.echo(render_terminal_qr(result["pairing_uri"]))
        typer.echo("")
    typer.echo(f"Gateway:      {result['gateway_name']}")
    typer.echo(f"LAN URLs:     {', '.join(result['urls']) if result['urls'] else '(none detected; pass --host <LAN_IP>)'}")
    typer.echo(f"Expires at:   {_format_timestamp(result['expires_at'])} (single-use)")
    typer.echo(f"Pairing code: {result['pairing_code']}")
    typer.echo(f"Deep link:    {result['pairing_uri']}")


@app.command("devices")
def list_devices(
    config: Annotated[str | None, typer.Option("-c", "--config", help="Path to nanobot config.json.")] = None,
) -> None:
    """List paired mobile devices."""
    config_path = _resolve_config_path(config)
    store = MobileDeviceStore(config_path.parent / "webui")
    devices, pending = store.snapshot()
    if not devices and not pending:
        typer.echo("No paired mobile devices.")
        return
    if devices:
        for dev in devices:
            status = "revoked" if dev["revoked_at"] is not None else "active"
            model_note = f" ({dev['model']})" if dev["model"] else ""
            typer.echo(
                f"{dev['device_id']}  [{status}]  {dev['name']}{model_note}  "
                f"platform={dev['platform']}  last_seen={_format_timestamp(dev['last_seen_at'])}"
            )
    if pending:
        typer.echo(f"\nPending pairings: {len(pending)}")
        for item in pending:
            typer.echo(f"  {item['pair_id']}  expires={_format_timestamp(item['expires_at'])}  label={item['label']}")


@app.command("revoke")
def revoke_device(
    device_id: Annotated[str, typer.Argument(help="Mobile device ID to revoke (from `nanobot mobile devices`).")],
    delete: Annotated[bool, typer.Option("--delete", help="Remove the device record completely after revoking.")] = False,
    config: Annotated[str | None, typer.Option("-c", "--config", help="Path to nanobot config.json.")] = None,
) -> None:
    """Revoke a paired mobile device immediately."""
    config_path = _resolve_config_path(config)
    store = MobileDeviceStore(config_path.parent / "webui")
    try:
        if delete:
            removed = store.delete_device(device_id)
            if not removed:
                typer.echo(f"Device not found: {device_id}", err=True)
                raise typer.Exit(1)
            typer.echo(f"Deleted mobile device {device_id}.")
        else:
            dev = store.revoke_device(device_id)
            typer.echo(f"Revoked mobile device {dev['device_id']} ({dev['name']}).")
    except MobilePairingError as exc:
        typer.echo(f"Error: {exc.message}", err=True)
        raise typer.Exit(1) from None
