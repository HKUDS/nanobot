from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from loguru import logger

from nanobot.apps.cli.discovery import catalog_command_available, invalidate_catalog_commands
from nanobot.apps.protocol import app_manifest
from nanobot.config.paths import get_runtime_subdir
from nanobot.security.workspace_policy import is_path_within

AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

_MAX_TOOL_OUTPUT_CHARS = 12_000
_MAX_ARTIFACT_SCAN_PATHS = 4_000
_MAX_ARTIFACT_REPORT = 12
_SAFE_NAME_RE = re.compile(r"[^a-z0-9_-]+")
_MENTION_RE = re.compile(r"(^|[\s([{])@([a-z0-9_-]+)\b", re.IGNORECASE)
_ENDORSEMENT_WORD_RE = re.compile(r"\bofficial\s+", re.IGNORECASE)
_ARTIFACT_EXTENSIONS = frozenset({
    ".csv",
    ".drawio",
    ".gif",
    ".html",
    ".jpeg",
    ".jpg",
    ".json",
    ".md",
    ".pdf",
    ".png",
    ".svg",
    ".txt",
    ".vsdx",
    ".webp",
    ".xml",
})
_INLINE_ARTIFACT_EXTENSIONS = frozenset({".gif", ".jpeg", ".jpg", ".png", ".webp"})
_ARTIFACT_IGNORE_DIRS = frozenset({
    ".git",
    ".hg",
    ".mypy_cache",
    ".nanobot",
    ".pytest_cache",
    ".ruff_cache",
    ".venv",
    "__pycache__",
    "build",
    "dist",
    "node_modules",
    "venv",
})


class CliAppError(ValueError):
    """User-facing CLI Apps failure."""

    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


@dataclass(slots=True)
class CliAppsRuntimeConfig:
    """Runtime knobs for CLI Apps."""

    run_timeout: int = 60


def _as_object_dict(value: object) -> dict[str, Any] | None:
    return cast(dict[str, Any], value) if isinstance(value, dict) else None


def _skill_name(name: str, *, legacy: bool = False) -> str:
    clean = _SAFE_NAME_RE.sub("-", name.lower()).strip("-")
    if not legacy:
        clean = clean.replace("_", "-")
    return f"cli-app-{clean or 'app'}"


def _plugin_skill_relative_path(name: str) -> str:
    skill_name = _skill_name(name)
    return f"plugins/{skill_name}/skills/{skill_name}/SKILL.md"


def cli_app_skill_relative_path(workspace: Path, name: str) -> str:
    """Return a CLI App's skill path, including the legacy location."""
    canonical = _plugin_skill_relative_path(name)
    legacy = f"skills/{_skill_name(name, legacy=True)}/SKILL.md"
    if not (workspace / canonical).is_file() and (workspace / legacy).is_file():
        return legacy
    return canonical


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        data: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None
    return _as_object_dict(data)


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2, ensure_ascii=False)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        tmp_path.write_text(payload, encoding="utf-8")
        tmp_path.replace(path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def _truncate(text: str, limit: int = _MAX_TOOL_OUTPUT_CHARS) -> str:
    if len(text) <= limit:
        return text
    omitted = len(text) - limit
    return text[:limit] + f"\n\n... truncated {omitted} characters ..."


class CliAppManager:
    """Run and detach CLI apps recorded on this host."""

    def __init__(
        self,
        *,
        workspace: Path,
        data_dir: Path | None = None,
        runtime: CliAppsRuntimeConfig | None = None,
    ) -> None:
        self.workspace = Path(workspace).expanduser()
        self.data_dir = Path(data_dir) if data_dir is not None else get_runtime_subdir("cli-apps")
        self.runtime = runtime or CliAppsRuntimeConfig()

    @property
    def installed_path(self) -> Path:
        return self.data_dir / "installed.json"

    def _load_installed(self) -> dict[str, Any]:
        data = _read_json(self.installed_path) or {}
        apps = _as_object_dict(data.get("apps"))
        return apps if apps is not None else data

    def _save_installed(self, installed: dict[str, Any]) -> None:
        _write_json(self.installed_path, {"schema_version": 1, "apps": installed})
        invalidate_catalog_commands()

    def installed_names(self) -> list[str]:
        """Return names explicitly installed through CLI Apps."""
        return sorted(str(name) for name in self._load_installed())

    def managed_plugin_owners(self, names: Iterable[str] | None = None) -> dict[Path, str]:
        """Group only wrappers that would be safe to detach with their CLI."""
        owners: dict[Path, str] = {}
        for name in self.installed_names() if names is None else names:
            if wrapper := self._generated_wrapper(name):
                _, manifest = wrapper
                owners[manifest.parent.resolve()] = name
        return owners

    def installed_skill_aliases(self) -> dict[str, str]:
        """Map pre-plugin CLI App skill names to their portable identities."""
        aliases: dict[str, str] = {}
        for name in self.installed_names():
            legacy = _skill_name(name, legacy=True)
            canonical = _skill_name(name)
            if legacy != canonical:
                aliases[legacy] = canonical
        return aliases

    @staticmethod
    def _installed_record(installed: dict[str, Any], name: str) -> tuple[str, dict[str, Any]]:
        for key, raw in installed.items():
            if key.lower() == name.lower():
                return key, _as_object_dict(raw) or {}
        raise CliAppError(f"CLI app '{name}' is not installed")

    def _installed_command(self, name: str) -> tuple[str, str, str]:
        name, record = self._installed_record(self._load_installed(), name)
        entry = record.get("entry_point")
        if not isinstance(entry, str) or not entry.strip():
            raise CliAppError(f"No entry point is recorded for '{name}'. Remove it from nanobot to disconnect it.")
        resolved = shutil.which(entry)
        if not resolved:
            raise CliAppError(f"{entry} is not available on PATH")
        return name, entry, resolved

    def mentioned_installed_apps(self, text: str) -> list[dict[str, str]]:
        """Return installed CLI Apps referenced as ``@name`` in user text."""
        if "@" not in text:
            return []
        installed = self._load_installed()
        if not installed:
            return []
        installed_by_name = {
            str(name).lower(): (str(name), _as_object_dict(data) or {})
            for name, data in installed.items()
        }
        seen: set[str] = set()
        mentions: list[dict[str, str]] = []
        for match in _MENTION_RE.finditer(text):
            wanted = str(match.group(2)).lower()
            if wanted in seen or wanted not in installed_by_name:
                continue
            installed_name, data = installed_by_name[wanted]
            seen.add(wanted)
            entry_point = str(data.get("entry_point") or "")
            mentions.append(
                {
                    "name": installed_name,
                    "entry_point": entry_point,
                    "source": str(data.get("source") or ""),
                    "skill": cli_app_skill_relative_path(self.workspace, installed_name),
                    "tool": "run_cli_app",
                }
            )
        return mentions

    def _app_payload(self, name: str, record: dict[str, Any]) -> dict[str, Any]:
        entry = record.get("entry_point")
        entry_point = entry if isinstance(entry, str) and entry.strip() else ""
        available = bool(entry_point and catalog_command_available(entry_point))
        display_name = str(record.get("display_name") or name)
        category = str(record.get("category") or "installed")
        description = _ENDORSEMENT_WORD_RE.sub("", str(record.get("description") or "")).strip()
        logo = str(record.get("logo_url") or "").strip()
        logo_url = logo if logo.startswith(("https://", "/")) else None
        brand_color = (str(record.get("brand_color") or "").strip() or None) if logo_url else None
        skill = cli_app_skill_relative_path(self.workspace, name)
        return {
            "name": name,
            "display_name": display_name,
            "category": category,
            "description": description,
            "requires": record.get("requires") or "",
            "source": "local",
            "entry_point": entry_point,
            "install_supported": False,
            "installed": True,
            "available": available,
            "status": "installed" if available else "missing",
            "logo_url": logo_url,
            "brand_color": brand_color,
            "skill_installed": (self.workspace / skill).is_file(),
            "manifest": app_manifest(
                app_id=name,
                display_name=display_name,
                version=str(record.get("version") or ""),
                description=description,
                category=category,
                source="local",
                logo_url=logo_url,
                brand_color=brand_color,
                capabilities=[
                    {"type": "cli", "entry_point": entry_point},
                    {"type": "skill", "path": skill},
                ],
                install={"supported": False, "strategy": "unsupported"},
                remove={"supported": True, "strategy": "detach", "verification": ["state_absent"]},
                trust={"registry": "local", "level": "local", "review_status": "local_install"},
            ),
        }

    def payload(self) -> dict[str, Any]:
        rows = [
            self._app_payload(name, _as_object_dict(raw) or {})
            for name, raw in self._load_installed().items()
        ]
        rows.sort(key=lambda item: (str(item["category"]), str(item["display_name"]).lower()))
        return {"apps": rows, "installed_count": len(rows)}

    def _subprocess_env(self) -> dict[str, str]:
        """Minimal env for CLI app subprocesses — no API keys or secrets.

        Uses an explicit allowlist so installed apps cannot read
        provider credentials from the parent process environment.
        """
        if sys.platform == "win32":
            sr = os.environ.get("SYSTEMROOT", r"C:\Windows")
            env = {
                "SYSTEMROOT": sr,
                "COMSPEC": os.environ.get("COMSPEC", f"{sr}\\system32\\cmd.exe"),
                "USERPROFILE": os.environ.get("USERPROFILE", ""),
                "HOMEDRIVE": os.environ.get("HOMEDRIVE", "C:"),
                "HOMEPATH": os.environ.get("HOMEPATH", "\\"),
                "TEMP": os.environ.get("TEMP", f"{sr}\\Temp"),
                "TMP": os.environ.get("TMP", f"{sr}\\Temp"),
                "PATHEXT": os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
                "PATH": os.environ.get("PATH", f"{sr}\\system32;{sr}"),
                "PYTHONUNBUFFERED": "1",
            }
            return env
        env = {
            "HOME": os.environ.get("HOME", "/tmp"),
            "LANG": os.environ.get("LANG", "C.UTF-8"),
            "TERM": os.environ.get("TERM", "dumb"),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "PYTHONUNBUFFERED": "1",
        }
        # Desktop CLIs use this directory to locate the running application.
        if "XDG_RUNTIME_DIR" in os.environ:
            env["XDG_RUNTIME_DIR"] = os.environ["XDG_RUNTIME_DIR"]
        return env

    def _run_argv(self, argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
        command = subprocess.list2cmdline(argv)
        logger.info("CLI Apps: running {}", command)
        result = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=self._subprocess_env(),
        )
        logger.info("CLI Apps: command exited with code {}: {}", result.returncode, command)
        output = (result.stderr or result.stdout or "").strip()
        if output:
            logger.info("CLI Apps command output:\n{}", _truncate(output, 4000))
        return result

    def _generated_skill(self, path: Path, name: str) -> bool:
        try:
            if not path.is_file() or path.resolve() != self.workspace.resolve() / path.relative_to(self.workspace):
                return False
            content = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError, RuntimeError):
            return False
        return "<!-- nanobot-cli-app-note -->" in content and f'name="{name}"' in content

    def _generated_wrapper(self, name: str) -> tuple[Path, Path] | None:
        skill = self.workspace / _plugin_skill_relative_path(name)
        if not self._generated_skill(skill, name):
            return None
        root = skill.parents[2]
        manifest = root / "plugin.json"
        if manifest.is_symlink() or not manifest.is_file():
            return None
        data = _read_json(manifest)
        if not (
            data and data.get("name") == _skill_name(name)
            and data.get("$schema") == AGENT_PLUGIN_SCHEMA
            and data.keys() <= {"$schema", "name", "version", "description"}
        ):
            return None
        # Moving plugin.json would also deactivate any independently added servers or skills.
        try:
            if (
                set(root.iterdir()) != {manifest, root / "skills"}
                or set(skill.parents[1].iterdir()) != {skill.parent}
                or set(skill.parent.iterdir()) != {skill}
            ):
                return None
        except OSError:
            return None
        return skill, manifest

    def _detach_local_skill(self, name: str) -> None:
        wrapper = self._generated_wrapper(name)
        legacy = self.workspace / "skills" / _skill_name(name, legacy=True) / "SKILL.md"
        groups: list[tuple[Path, ...]] = [wrapper] if wrapper else []
        if self._generated_skill(legacy, name):
            groups.append((legacy,))
        for files in groups:
            # Old receipts have no content hashes. Move wrappers out of discovery without losing edits.
            backup = Path(tempfile.mkdtemp(prefix=f".{_skill_name(name)}-detached-", dir=self.workspace))
            for file in files:
                file.rename(backup / file.name)
            for directory in files[0].parents[:1 if files[0] == legacy else 3]:
                with suppress(OSError):
                    directory.rmdir()

    def detach(self, name: str) -> dict[str, Any]:
        installed = self._load_installed()
        name, _ = self._installed_record(installed, name)
        self._detach_local_skill(name)
        del installed[name]
        self._save_installed(installed)
        return self.payload() | {
            "last_action": {
                "ok": True, "removed": True, "verification": ["state_absent"],
                "message": f"Removed {name} from nanobot. No system packages were uninstalled.",
            }
        }

    def test(self, name: str) -> dict[str, Any]:
        _, entry, resolved = self._installed_command(name)
        result = self._run_argv([resolved, "--help"], timeout=min(self.runtime.run_timeout, 30))
        ok = result.returncode == 0
        output = _truncate((result.stdout or result.stderr or "").strip(), 3000)
        return self.payload() | {
            "last_action": {
                "ok": ok,
                "message": f"{entry} --help exited {result.returncode}",
                "output": output,
            }
        }

    def _resolve_cwd(
        self,
        working_dir: str | None,
        *,
        restrict_to_workspace: bool,
    ) -> Path:
        cwd = Path(working_dir).expanduser() if working_dir else self.workspace
        cwd = cwd.resolve(strict=False)
        workspace = self.workspace.resolve(strict=False)
        if restrict_to_workspace and not is_path_within(cwd, workspace):
            raise CliAppError("working_dir is outside the configured workspace")
        return cwd

    def _iter_artifact_candidates(self, cwd: Path) -> list[Path]:
        if not cwd.is_dir():
            return []
        out: list[Path] = []
        stack = [cwd]
        scanned = 0
        while stack and scanned < _MAX_ARTIFACT_SCAN_PATHS:
            directory = stack.pop()
            try:
                entries = sorted(directory.iterdir(), key=lambda path: path.name.lower())
            except OSError:
                continue
            for path in entries:
                if scanned >= _MAX_ARTIFACT_SCAN_PATHS:
                    break
                scanned += 1
                try:
                    if path.is_dir() and not path.is_symlink():
                        if path.name not in _ARTIFACT_IGNORE_DIRS:
                            stack.append(path)
                        continue
                    if path.is_file() and path.suffix.lower() in _ARTIFACT_EXTENSIONS:
                        out.append(path.resolve(strict=False))
                except OSError:
                    continue
        return out

    def _artifact_snapshot(self, cwd: Path) -> dict[Path, tuple[int, int]]:
        snapshot: dict[Path, tuple[int, int]] = {}
        for path in self._iter_artifact_candidates(cwd):
            try:
                stat = path.stat()
            except OSError:
                continue
            snapshot[path] = (stat.st_mtime_ns, stat.st_size)
        return snapshot

    def _changed_artifacts(
        self,
        cwd: Path,
        before: dict[Path, tuple[int, int]],
    ) -> list[Path]:
        changed: list[tuple[int, Path]] = []
        for path, stamp in self._artifact_snapshot(cwd).items():
            if before.get(path) == stamp:
                continue
            changed.append((stamp[0], path))
        changed.sort(key=lambda item: (item[0], item[1].name.lower()))
        return [path for _, path in changed[-_MAX_ARTIFACT_REPORT:]]

    def _format_artifact_path(self, cwd: Path, path: Path) -> str:
        try:
            return path.relative_to(cwd).as_posix()
        except ValueError:
            return path.name

    @staticmethod
    def _format_artifact_size(path: Path) -> str:
        try:
            size = path.stat().st_size
        except OSError:
            return "unknown size"
        if size < 1024:
            return f"{size} B"
        if size < 1024 * 1024:
            return f"{size / 1024:.1f} KB"
        return f"{size / (1024 * 1024):.1f} MB"

    def _format_artifact_lines(self, cwd: Path, paths: list[Path]) -> list[str]:
        lines: list[str] = []
        for path in paths:
            rel = self._format_artifact_path(cwd, path)
            ext = path.suffix.lower()
            kind = (
                "previewable image"
                if ext in _INLINE_ARTIFACT_EXTENSIONS
                else ext.lstrip(".") or "file"
            )
            lines.append(f"- {rel} ({kind}, {self._format_artifact_size(path)})")
        return lines

    def run(
        self,
        name: str,
        args: list[str] | None = None,
        *,
        json_output: bool = False,
        working_dir: str | None = None,
        timeout: int | None = None,
        restrict_to_workspace: bool = False,
    ) -> str:
        name, entry, resolved = self._installed_command(name)
        cwd = self._resolve_cwd(working_dir, restrict_to_workspace=restrict_to_workspace)
        clean_args = [str(arg) for arg in (args or [])]
        if json_output and "--json" not in clean_args:
            clean_args = ["--json", *clean_args]
        effective_timeout = max(1, min(timeout or self.runtime.run_timeout, 600))
        artifact_snapshot = self._artifact_snapshot(cwd)
        try:
            result = subprocess.run(
                [resolved, *clean_args],
                cwd=str(cwd),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=effective_timeout,
                env=self._subprocess_env(),
            )
        except subprocess.TimeoutExpired:
            return f"CLI app '{name}' timed out after {effective_timeout}s"
        output = [
            f"CLI app '{name}' exited {result.returncode}.",
            f"Command: {entry} {' '.join(shlex.quote(arg) for arg in clean_args)}".rstrip(),
        ]
        if result.stdout:
            output.append("\nSTDOUT:\n" + result.stdout.rstrip())
        if result.stderr:
            output.append("\nSTDERR:\n" + result.stderr.rstrip())
        artifacts = self._changed_artifacts(cwd, artifact_snapshot)
        if artifacts:
            output.append(
                "\nArtifacts created or updated:\n"
                + "\n".join(self._format_artifact_lines(cwd, artifacts))
            )
            if any(path.suffix.lower() in _INLINE_ARTIFACT_EXTENSIONS for path in artifacts):
                output.append(
                    "\nTo show a preview in WebUI, reference a raster artifact with Markdown "
                    "using its workspace-relative path, for example `![diagram](diagram.png)`."
                )
        return _truncate("\n".join(output))
