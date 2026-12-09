from __future__ import annotations

import os
import platform
import shlex
import shutil
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from packaging.version import Version

from nanobot.installation_receipt import RECEIPT_NAME
from nanobot.releases import ReleaseRecord

if TYPE_CHECKING:
    from nanobot.update_plan import InstallationSnapshot

Method = Literal["managed", "uv", "pipx", "pip", "source", "container", "system", "application"]


def installation_method(installation: InstallationSnapshot) -> Method:
    if installation.owner == "venv":
        return "managed" if RECEIPT_NAME in installation.records else "pip"
    return installation.owner


def shell_command(arguments: list[str], *, windows: bool, environment: tuple[str, str] | None = None) -> str:
    """Bind a manager root without changing the user's persistent shell settings."""
    if not windows:
        return shlex.join(["env", "=".join(environment), *arguments] if environment else arguments)
    def quote(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"
    command = "& " + " ".join(quote(value) for value in arguments)
    if environment:
        name, value = environment
        command = (f"& {{ $nanobotPrevious = $env:{name}\n"
                   f"  try {{ $env:{name} = {quote(value)}; {command} }}\n"
                   f"  finally {{ $env:{name} = $nanobotPrevious }}\n}}")
    return command


class UpdateGuide(ReleaseRecord):
    method: Method
    host: str
    environment: str
    update_command: str | None = None
    reason: Literal["registry", "preview", "policy", "extras", "manager", "source", "container", "system", "application", "review", "restart"]


def update_guide(installation: InstallationSnapshot, target_version: str, *,
                 extras: list[str] | None, current: bool = True) -> UpdateGuide:
    """Only offer commands whose owner and environment have been identified."""
    method = installation_method(installation)
    windows = os.name == "nt"
    guide = UpdateGuide(method=method, host=platform.node(), environment=installation.environment, reason="review")
    if method == "application":
        return guide.model_copy(update={"reason": method})
    if not current or Version(target_version) < Version(installation.installed_version) or any(
        ord(char) < 32 for value in (installation.python, installation.environment, installation.running_package) for char in value
    ):
        return guide
    if Version(target_version) == Version(installation.installed_version) and method != "container":
        return guide.model_copy(update={"reason": "restart"})
    if method in {"source", "container", "system"}:
        return guide.model_copy(update={"reason": method})
    if method in {"uv", "pipx"}:
        directory = Path(installation.environment)
        manager = shutil.which(method)
        policy = installation.manager
        if not manager or (method == "uv" and directory.name != "nanobot-ai") or (method == "pipx" and (directory.parent.name != "venvs" or not directory.name.startswith("nanobot-ai"))):
            return guide.model_copy(update={"reason": "manager"})
        if policy is None or policy.source != "registry" or policy.restriction(target_version):
            return guide.model_copy(update={"reason": "policy"})
        if Version(target_version).is_prerelease:
            return guide.model_copy(update={"reason": "preview"})
        root = ("UV_TOOL_DIR", str(directory.parent)) if method == "uv" else ("PIPX_HOME", str(directory.parent.parent))
        prefix = [manager, "tool"] if method == "uv" else [manager]
        return guide.model_copy(update={"reason": "registry", "update_command": shell_command([*prefix, "upgrade", directory.name], windows=windows, environment=root)})
    if Version(target_version).is_prerelease:
        return guide.model_copy(update={"reason": "preview"})
    if extras is None:
        return guide.model_copy(update={"reason": "extras"})
    requirement = "nanobot-ai" + (f"[{','.join(extras)}]" if extras else "") + f"=={target_version}"
    return guide.model_copy(update={"reason": "registry", "update_command": shell_command([installation.python, "-I", "-m", "pip", "install", "--upgrade", requirement], windows=windows)})
