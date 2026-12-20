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


def trigger_command(trigger_id: str, workspace: Path, *, gateway_workspace: str | None) -> str:
    parts = ["nanobot"]
    home = get_selected_home_path()
    if home is not None:
        parts.extend(("--home", _shell_arg(str(home))))
    parts.append("trigger")
    # A named home remembers launch flags, not the workspace read from config.
    # Only an explicit gateway selector pins the queue independently of config and cwd.
    if home is None or gateway_workspace != str(workspace):
        config = get_config_path()
        if config != get_home_path() / "config.json":
            parts.extend(("--config", _shell_arg(str(config.resolve()))))
        parts.extend(("--workspace", _shell_arg(str(workspace))))
    parts.extend((_shell_arg(trigger_id), '"message"'))
    return " ".join(parts)
