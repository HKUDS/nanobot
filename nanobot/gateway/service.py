from __future__ import annotations

import os
import plistlib
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from nanobot.gateway import GatewayStartOptions, build_gateway_command

ServiceManagerKind = Literal["auto", "systemd", "launchd"]

@dataclass(frozen=True)
class GatewayServiceOptions:
    start: GatewayStartOptions
    name: str = "nanobot-gateway"
    manager: ServiceManagerKind = "auto"
    enable: bool = True
    start_now: bool = True
    python_executable: str = sys.executable

@dataclass(frozen=True)
class GatewayServiceResult:
    ok: bool
    message: str
    manager: str
    path: Path | None
    commands: tuple[tuple[str, ...], ...] = ()
    content: str | None = None

class GatewayServiceInstaller:
    def __init__(self, *, platform_name: str | None = None,
        subprocess_run: Callable[..., Any] = subprocess.run, home: Path | None = None) -> None:
        self.platform_name = platform_name or _platform_name()
        self._subprocess_run = subprocess_run
        self.home = home or Path.home()

    def install(self, options: GatewayServiceOptions, *, dry_run: bool = False) -> GatewayServiceResult:
        manager = self._resolve_manager(options.manager)
        command = build_gateway_command(options.python_executable, options.start)
        workdir_text = _working_directory_text(options.start)
        extra_dirs: list[Path] = []
        pre_cmd: tuple[str, ...] | None = None
        if manager == "systemd":
            unit_name = _systemd_unit_name(options.name)
            path = self.home / ".config" / "systemd" / "user" / unit_name
            quoted = " ".join(_systemd_quote(part) for part in command)
            content = "\n".join(["[Unit]", f"Description=Nanobot Gateway ({options.name})",
                "After=network-online.target", "Wants=network-online.target", "", "[Service]", "Type=simple",
                f"WorkingDirectory={_systemd_quote(str(workdir_text))}", f"ExecStart={quoted}",
                "Restart=on-failure", "SuccessExitStatus=SIGTERM", "RestartSec=10",
                "Environment=PYTHONUNBUFFERED=1", "NoNewPrivileges=yes", "", "[Install]", "WantedBy=default.target", ""])
            commands: list[tuple[str, ...]] = [("systemctl", "--user", "daemon-reload")]
            if options.enable:
                commands.append(("systemctl", "--user", "enable", unit_name))
            if options.start_now:
                commands.append(("systemctl", "--user", "restart", unit_name))
        elif manager == "launchd":
            label, log_stem = _launchd_label(options.name), _safe_service_name(options.name)
            path = self.home / "Library" / "LaunchAgents" / f"{label}.plist"
            log_dir = (Path(options.start.home) if options.start.home else self.home / ".nanobot") / "logs"
            extra_dirs.append(log_dir)
            content = plistlib.dumps({"Label": label, "ProgramArguments": command, "WorkingDirectory": workdir_text,
                "RunAtLoad": bool(options.enable), "KeepAlive": {"SuccessfulExit": False},
                "StandardOutPath": str(log_dir / f"{log_stem}.launchd.log"),
                "StandardErrorPath": str(log_dir / f"{log_stem}.launchd.err.log")}, sort_keys=False).decode("utf-8")
            domain = _launchd_domain()
            commands = ([("launchctl", "bootstrap", domain, str(path))] if options.start_now else []) + (
                [("launchctl", "enable", f"{domain}/{label}")] if options.enable else []) + (
                [("launchctl", "kickstart", "-k", f"{domain}/{label}")] if options.start_now else [])
            if options.start_now:
                pre_cmd = ("launchctl", "bootout", domain, str(path))
        else:
            return GatewayServiceResult(False, f"unsupported_service_manager:{manager}", manager, None)
        if dry_run:
            return GatewayServiceResult(True, "service_install_dry_run", manager, path, tuple(commands), content)
        for directory in (_working_directory(options.start), path.parent, *extra_dirs):
            directory.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        if pre_cmd is not None:
            self._run_best_effort(pre_cmd)
        for command_args in commands:
            self._subprocess_run(list(command_args), check=True)
        return GatewayServiceResult(True, "service_installed", manager, path, tuple(commands), content)

    def uninstall(self, *, name: str = "nanobot-gateway", manager: ServiceManagerKind = "auto",
        dry_run: bool = False) -> GatewayServiceResult:
        if (resolved := self._resolve_manager(manager)) == "systemd":
            unit_name = _systemd_unit_name(name)
            path = self.home / ".config" / "systemd" / "user" / unit_name
            commands: tuple[tuple[str, ...], ...] = (("systemctl", "--user", "disable", "--now", unit_name),
                ("systemctl", "--user", "daemon-reload"))
        elif resolved == "launchd":
            label, domain = _launchd_label(name), _launchd_domain()
            path = self.home / "Library" / "LaunchAgents" / f"{label}.plist"
            commands = (("launchctl", "bootout", domain, str(path)), ("launchctl", "disable", f"{domain}/{label}"))
        else:
            return GatewayServiceResult(False, f"unsupported_service_manager:{resolved}", resolved, None)
        if dry_run:
            return GatewayServiceResult(True, "service_uninstall_dry_run", resolved, path, commands)
        if resolved == "systemd":
            self._run_best_effort(commands[0])
            path.unlink(missing_ok=True)
            self._subprocess_run(list(commands[1]), check=True)
        else:
            for command_args in commands:
                self._run_best_effort(command_args)
            path.unlink(missing_ok=True)
        return GatewayServiceResult(True, "service_uninstalled", resolved, path, commands)

    def _resolve_manager(self, manager: ServiceManagerKind) -> str:
        if manager != "auto":
            return manager
        return "launchd" if self.platform_name == "Darwin" else "systemd" if self.platform_name == "Linux" else self.platform_name.lower()

    def _run_best_effort(self, command_args: tuple[str, ...]) -> None:
        self._subprocess_run(list(command_args), check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def _platform_name() -> str:
    return "Darwin" if sys.platform == "darwin" else "Linux" if sys.platform.startswith("linux") else "Windows" if sys.platform.startswith("win") else sys.platform

def _working_directory(options: GatewayStartOptions) -> Path:
    return Path(options.workspace).expanduser() if options.workspace else Path.home()

def _working_directory_text(options: GatewayStartOptions) -> str:
    return os.path.expanduser(options.workspace) if options.workspace else str(Path.home())

def _systemd_unit_name(name: str) -> str:
    return stem if (stem := _safe_service_name(name)).endswith(".service") else f"{stem}.service"

def _launchd_label(name: str) -> str:
    return name if name.startswith("ai.nanobot.") else f"ai.nanobot.{_safe_service_name(name).removeprefix('nanobot-').replace('-', '.')}"

def _safe_service_name(name: str) -> str:
    return re.sub(r"[^a-z0-9_.-]+", "-", name.strip().lower()).strip(".-") or "nanobot-gateway"

def _launchd_domain() -> str:
    return f"gui/{getuid()}" if (getuid := getattr(os, "getuid", None)) is not None else "gui/current"

def _systemd_quote(value: str) -> str:
    return value if value and not re.search(r"\s|['\"\\]", value) else '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'
