"""Build copyable local trigger commands for the running instance's shell."""

import os
import shlex
from pathlib import Path

from nanobot.config.home import get_home_path, get_selected_home_path
from nanobot.config.paths import get_config_path


def _shell_arg(value: str) -> str:
    if os.name == "nt":  # PowerShell literal argument
        return "'" + value.replace("'", "''") + "'"
    return shlex.quote(value)


def trigger_command(trigger_id: str, workspace: Path, *, gateway_home: Path | None) -> str:
    if gateway_home is not None:
        return f'nanobot --home {_shell_arg(str(gateway_home))} trigger {_shell_arg(trigger_id)} "message"'
    parts = ["nanobot"]
    if home := get_selected_home_path():
        parts.extend(("--home", _shell_arg(str(home))))
    parts.append("trigger")
    config = get_config_path()
    if config != get_home_path() / "config.json":
        parts.extend(("--config", _shell_arg(str(config.resolve()))))
    parts.extend(("--workspace", _shell_arg(str(workspace.resolve())), _shell_arg(trigger_id), '"message"'))
    return " ".join(parts)
