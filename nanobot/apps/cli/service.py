from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import suppress
from dataclasses import dataclass
from importlib import metadata as importlib_metadata
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlparse

import httpx
from loguru import logger

from nanobot.agent.skill_metadata import parse_skill_metadata, valid_skill_metadata
from nanobot.apps.cli.discovery import catalog_command_available, invalidate_catalog_commands
from nanobot.apps.protocol import app_manifest, compact_dict
from nanobot.config.paths import get_runtime_subdir
from nanobot.installation_receipt import application_package_blocked_reason
from nanobot.security.workspace_policy import is_path_within

AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
NANOBOT_EXTENSION_REGISTRY_URL = "https://raw.githubusercontent.com/Re-bin/nanobot-extension/main/registry.json"
NANOBOT_EXTENSION_RAW_BASE = "https://raw.githubusercontent.com/Re-bin/nanobot-extension/main"

_MAX_TOOL_OUTPUT_CHARS = 12_000
_MAX_ARTIFACT_SCAN_PATHS = 4_000
_MAX_ARTIFACT_REPORT = 12
_SAFE_NAME_RE = re.compile(r"[^a-z0-9_-]+")
_SAFE_NPM_DIR_RE = re.compile(r"^[a-z0-9._-]+$", re.IGNORECASE)
_MENTION_RE = re.compile(r"(^|[\s([{])@([a-z0-9_-]+)\b", re.IGNORECASE)
_SHELL_META_CHARS = ("|", "&&", "||", ";", "$(", "`", ">", "<")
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

    install_timeout: int = 300
    run_timeout: int = 60
    catalog_ttl_seconds: int = 3600


def _now() -> float:
    return time.time()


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


def _has_shell_meta(command: str) -> bool:
    return any(char in command for char in _SHELL_META_CHARS)


def _command_exists(command: str) -> bool:
    try:
        parts = shlex.split(command)
    except ValueError:
        return False
    if not parts:
        return False
    return shutil.which(parts[0]) is not None


def _is_pip_install_command(command: str) -> bool:
    try:
        tokens = shlex.split(command)
    except ValueError:
        return False
    return (
        len(tokens) >= 3
        and tokens[:2] == ["pip", "install"]
    ) or (
        len(tokens) >= 5
        and tokens[1:4] == ["-m", "pip", "install"]
        and tokens[0] in {"python", "python3", sys.executable}
    )


def _pip_uninstall_args_from_command(command: str) -> list[str] | None:
    if not command or _has_shell_meta(command):
        return None
    try:
        tokens = shlex.split(command)
    except ValueError:
        return None
    if tokens[:2] == ["pip", "uninstall"]:
        args = tokens[2:]
    elif (
        len(tokens) >= 5
        and tokens[1:4] == ["-m", "pip", "uninstall"]
        and tokens[0] in {"python", "python3", sys.executable}
    ):
        args = tokens[4:]
    else:
        return None
    packages = [arg for arg in args if arg not in {"-y", "--yes"}]
    if not packages or any(arg.startswith("-") for arg in packages):
        return None
    return packages


def _console_script_distribution(entry_point: str) -> str | None:
    if not entry_point:
        return None
    try:
        distributions = importlib_metadata.distributions()
    except Exception:
        return None
    for distribution in distributions:
        try:
            entry_points = distribution.entry_points
        except Exception:
            continue
        for item in entry_points:
            if item.group != "console_scripts" or item.name != entry_point:
                continue
            try:
                name: object = cast(Any, distribution.metadata).get("Name")
            except Exception:
                name = None
            fallback_name = cast(object, getattr(distribution, "name", ""))
            return str(name or fallback_name or "").strip() or None
    return None


def _brand_payload(app: dict[str, Any]) -> tuple[str | None, str | None]:
    declared_logo = str(app.get("logo_url") or "").strip()
    if declared_logo.startswith(("https://", "/")):
        declared_color = str(app.get("brand_color") or "").strip()
        return declared_logo, declared_color or None

    return None, None


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        data: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return _as_object_dict(data)


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2, ensure_ascii=False)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.{int(_now() * 1_000_000)}.tmp")
    try:
        tmp_path.write_text(payload, encoding="utf-8")
        tmp_path.replace(path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def _safe_skill_path(value: str) -> str | None:
    if not value.startswith("skills/"):
        return None
    parts = value.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        return None
    return value if parts[-1] == "SKILL.md" else None


def _skill_content_url(skill_md: str) -> str | None:
    raw_base = NANOBOT_EXTENSION_RAW_BASE
    safe_path = _safe_skill_path(skill_md)
    if safe_path:
        return f"{raw_base.rstrip('/')}/{safe_path}"
    parsed = urlparse(skill_md)
    if parsed.scheme != "https" or parsed.netloc != "raw.githubusercontent.com":
        return None
    raw_prefix = raw_base.rstrip("/") + "/"
    if not skill_md.startswith(raw_prefix):
        return None
    suffix = skill_md.removeprefix(raw_prefix)
    return skill_md if _safe_skill_path(suffix) else None


def _truncate(text: str, limit: int = _MAX_TOOL_OUTPUT_CHARS) -> str:
    if len(text) <= limit:
        return text
    omitted = len(text) - limit
    return text[:limit] + f"\n\n... truncated {omitted} characters ..."


def _registry_data(response: httpx.Response) -> dict[str, Any]:
    response.raise_for_status()
    fetched = _as_object_dict(response.json())
    if fetched is None:
        raise ValueError("registry response must be an object")
    return fetched


def _catalog_description(app: dict[str, Any]) -> str:
    description = str(app.get("description") or "")
    return _ENDORSEMENT_WORD_RE.sub("", description).strip()


class CliAppManager:
    """Manage local CLI apps independently of extension discovery."""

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

    def _cache_path(self, source: str) -> Path:
        return self.data_dir / f"{source}_registry_cache.json"

    def _cached_registry(self, cache_path: Path) -> tuple[dict[str, Any] | None, float]:
        cached = _read_json(cache_path)
        if not cached:
            return None, 0.0
        data = _as_object_dict(cached.get("data"))
        if data is None:
            return None, 0.0
        try:
            cached_at = float(cached.get("_cached_at", 0))
        except (TypeError, ValueError):
            cached_at = 0.0
        return data, cached_at

    def _load_installed(self) -> dict[str, Any]:
        data = _read_json(self.installed_path) or {}
        apps = _as_object_dict(data.get("apps"))
        return apps if apps is not None else data

    def _save_installed(self, installed: dict[str, Any]) -> None:
        _write_json(self.installed_path, {"schema_version": 1, "apps": installed})
        invalidate_catalog_commands()

    def installed_names(self) -> list[str]:
        """Return registry names explicitly installed through CLI Apps."""
        return sorted(str(name) for name in self._load_installed())

    def managed_plugin_owners(self) -> dict[Path, str]:
        """Map the plugin directories managed by installed CLI Apps to their owners."""
        return {
            (self.workspace / _plugin_skill_relative_path(name)).parents[2].resolve(): name
            for name in self.installed_names()
        }

    def installed_skill_aliases(self) -> dict[str, str]:
        """Map pre-plugin CLI App skill names to their portable identities."""
        aliases: dict[str, str] = {}
        for name in self.installed_names():
            legacy = _skill_name(name, legacy=True)
            canonical = _skill_name(name)
            if legacy != canonical:
                aliases[legacy] = canonical
        return aliases

    def _cache_within_ttl(self, cached_at: float) -> bool:
        return _now() - cached_at < self.runtime.catalog_ttl_seconds

    def _fetch_registry(
        self,
        url: str,
        cache_path: Path,
        *,
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        data, cached_at = self._cached_registry(cache_path)
        if not force_refresh and data is not None and self._cache_within_ttl(cached_at):
            return data

        try:
            fetched = _registry_data(httpx.get(url, timeout=15.0, follow_redirects=True))
        except Exception:
            if data is not None:
                return data
            raise

        _write_json(cache_path, {"_cached_at": _now(), "data": fetched})
        return fetched

    async def _fetch_registry_async(
        self,
        url: str,
        cache_path: Path,
        *,
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        data, cached_at = await asyncio.to_thread(self._cached_registry, cache_path)
        if not force_refresh and data is not None and self._cache_within_ttl(cached_at):
            return data

        try:
            async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                response = await client.get(url)
            fetched = _registry_data(response)
        except Exception:
            if data is not None:
                return data
            raise

        await asyncio.to_thread(_write_json, cache_path, {"_cached_at": _now(), "data": fetched})
        return fetched

    async def refresh_catalog_cache(self, *, force_refresh: bool = False) -> None:
        await self._fetch_registry_async(
            NANOBOT_EXTENSION_REGISTRY_URL, self._cache_path("extensions"), force_refresh=force_refresh,
        )

    def catalog(
        self,
        *,
        force_refresh: bool = False,
        cache_only: bool = False,
    ) -> tuple[list[dict[str, Any]], str | None]:
        path = self._cache_path("extensions")
        if cache_only:
            registry, _ = self._cached_registry(path)
        else:
            try:
                registry = self._fetch_registry(NANOBOT_EXTENSION_REGISTRY_URL, path, force_refresh=force_refresh)
            except (httpx.HTTPError, OSError, ValueError):
                return [], None
        if not registry or not isinstance(registry.get("clis"), list):
            return [], None
        apps: dict[str, dict[str, Any]] = {}
        for raw in cast(list[object], registry["clis"]):
            entry = _as_object_dict(raw)
            if entry and isinstance(entry.get("name"), str) and entry["name"]:
                apps[entry["name"].lower()] = {**entry, "_source": "extensions"}
        updated = (_as_object_dict(registry.get("meta")) or {}).get("updated")
        return list(apps.values()), updated if isinstance(updated, str) else None

    def catalog_cache_fresh(self) -> bool:
        data, cached_at = self._cached_registry(self._cache_path("extensions"))
        return data is not None and self._cache_within_ttl(cached_at)

    def get_app(self, name: str, *, force_refresh: bool = False) -> dict[str, Any]:
        installed = self._load_installed()
        for app in self.catalog(force_refresh=force_refresh)[0]:
            if app["name"].lower() != name.lower():
                continue
            for key, raw in installed.items():
                if _skill_name(key) != _skill_name(name):
                    continue
                if key != app["name"] or not self._matches_extension(_as_object_dict(raw) or {}, app):
                    raise CliAppError(
                        f"'{key}' is managed locally. Remove it from nanobot before installing another app.",
                        status=409,
                    )
            return app
        raise CliAppError(f"CLI app '{name}' not found", status=404)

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

    def _strategy(self, app: dict[str, Any]) -> str:
        package_manager = str(app.get("package_manager") or "").lower()
        install_strategy = str(app.get("install_strategy") or "").lower()
        if package_manager == "bundled" or install_strategy == "bundled":
            return "bundled"
        if package_manager in {"npm", "brew", "uv", "pip"}:
            return package_manager
        if app.get("npm_package"):
            return "npm"
        install_cmd = str(app.get("install_cmd") or "")
        if _is_pip_install_command(install_cmd):
            return "pip"
        return "unsupported"

    def _install_supported(self, app: dict[str, Any], strategy: str) -> bool:
        return strategy != "unsupported" and not _has_shell_meta(str(app.get("install_cmd") or ""))

    def _app_payload(
        self,
        app: dict[str, Any],
        installed: dict[str, Any],
    ) -> dict[str, Any]:
        name = str(app["name"])
        entry_point = str(app.get("entry_point") or "")
        strategy = self._strategy(app)
        local_only = app.get("_source") != "extensions"
        install_supported = not local_only and self._install_supported(app, strategy)
        is_installed = name in installed
        available = bool(entry_point and catalog_command_available(entry_point))
        if is_installed and available:
            status = "installed"
        elif is_installed:
            status = "missing"
        elif not install_supported:
            status = "unsupported"
        elif available:
            status = "available"
        else:
            status = "not_installed"
        logo_url, brand_color = _brand_payload(app)
        row: dict[str, Any] = {
            "name": name,
            "display_name": app.get("display_name") or name,
            "category": app.get("category") or "uncategorized",
            "description": _catalog_description(app),
            "requires": app.get("requires") or "",
            "source": app.get("_source") or "local",
            "local_only": local_only,
            "entry_point": entry_point,
            "install_supported": install_supported,
            "installed": is_installed,
            "available": available,
            "status": status,
            "logo_url": logo_url,
            "brand_color": brand_color,
            "skill_installed": (self.workspace / cli_app_skill_relative_path(self.workspace, name)).is_file(),
        }
        row["manifest"] = self._manifest_payload(app, row, strategy)
        return row

    def _package_ref(self, app: dict[str, Any], strategy: str) -> dict[str, Any] | None:
        if strategy == "npm":
            name = str(app.get("npm_package") or "").strip()
        elif strategy in {"pip", "brew", "uv"}:
            try:
                if strategy == "pip":
                    can_uninstall = self._pip_available() or catalog_command_available("uv")
                    uninstall = self._pip_uninstall_packages(app) if can_uninstall else None
                else:
                    uninstall = self._argv_for_action(app, "uninstall")
            except CliAppError:
                uninstall = None
            name = uninstall[-1] if uninstall else ""
        else:
            return None
        return compact_dict({"manager": strategy, "name": name})

    def _manifest_payload(
        self,
        app: dict[str, Any],
        row: dict[str, Any],
        strategy: str,
    ) -> dict[str, Any]:
        name = row["name"]
        entry_point = row["entry_point"]
        source = "local" if row["local_only"] else "nanobot-extension"
        skill_path = _plugin_skill_relative_path(name)
        plugin_path = f"plugins/{_skill_name(name)}"
        capabilities = [
            compact_dict({
                "type": "cli",
                "entry_point": entry_point,
                "package": self._package_ref(app, strategy),
            }),
            {"type": "skill", "path": skill_path},
        ]
        install = compact_dict({
            "supported": row["install_supported"],
            "strategy": strategy,
            "managed_paths": [plugin_path],
            "verification": ["entry_point_available"] if entry_point else [],
        })
        remove = compact_dict({
            "supported": strategy != "unsupported",
            "strategy": strategy,
            "managed_paths": [plugin_path],
            "verification": (
                ["package_manager_ok", "entry_point_absent", "managed_paths_absent"]
                if strategy not in {"bundled", "unsupported"}
                else ["nanobot_state_absent", "managed_paths_absent"]
            ),
        })
        if row["local_only"]:
            remove = {"supported": True, "strategy": "detach", "verification": ["state_absent"]}
        return app_manifest(
            app_id=name,
            display_name=str(row["display_name"]),
            version=str(app.get("version") or ""),
            description=row["description"],
            category=str(row["category"]),
            source=source,
            logo_url=row["logo_url"],
            brand_color=row["brand_color"],
            capabilities=capabilities,
            install=install,
            remove=remove,
            trust={
                "registry": source,
                "level": "local" if row["local_only"] else "catalog",
                "review_status": "local_install" if row["local_only"] else "catalog_entry",
            },
        )

    @staticmethod
    def _matches_extension(entry: dict[str, Any], app: dict[str, Any]) -> bool:
        # A matching name alone cannot grant a new catalog control over an existing install.
        return (
            entry.get("source") == "extensions"
            and bool(entry.get("entry_point"))
            and entry["entry_point"] == app.get("entry_point")
        )

    def _installed_app(
        self, name: str, entry: dict[str, Any], catalog: dict[str, dict[str, Any]],
    ) -> dict[str, Any]:
        app = catalog.get(name)
        if app and self._matches_extension(entry, app):
            return app
        return {
            **entry,
            "name": name,
            "_source": "local",
            "category": entry.get("category") or "installed",
            "package_manager": "bundled",
        }

    def payload(
        self, *, force_refresh: bool = False, cache_only: bool = False, installed_only: bool = False,
    ) -> dict[str, Any]:
        apps, updated = self.catalog(force_refresh=force_refresh, cache_only=cache_only or installed_only)
        installed = self._load_installed()
        catalog = {app["name"]: app for app in apps}
        rows = [
            self._app_payload(self._installed_app(name, _as_object_dict(raw) or {}, catalog), installed)
            for name, raw in installed.items()
        ]
        if not installed_only:
            owned = {_skill_name(name) for name in installed}
            rows.extend(self._app_payload(app, installed) for app in apps if _skill_name(app["name"]) not in owned)
        rows.sort(key=lambda item: (str(item["category"]), str(item["display_name"]).lower()))
        return {
            "apps": rows,
            "installed_count": len(installed),
            "catalog_updated_at": None if installed_only else updated,
        }

    def installed_payload(self) -> dict[str, Any]:
        return self.payload(installed_only=True)

    def _pip_package_from_install(self, app: dict[str, Any]) -> str | None:
        install_cmd = str(app.get("install_cmd") or "")
        try:
            tokens = shlex.split(install_cmd)
        except ValueError:
            return None
        if tokens[:2] == ["pip", "install"]:
            args = tokens[2:]
        elif len(tokens) >= 5 and tokens[1:4] == ["-m", "pip", "install"]:
            args = tokens[4:]
        else:
            return None
        args = [arg for arg in args if not arg.startswith("-")]
        if len(args) != 1 or args[0].startswith("git+"):
            return None
        return args[0]

    @staticmethod
    def _pip_available() -> bool:
        """Return True if pip is importable for the current interpreter."""
        from importlib.util import find_spec

        return find_spec("pip") is not None

    def _pip_install_argv(self, app: dict[str, Any], *, update: bool = False) -> list[str]:
        install_cmd = str(app.get("install_cmd") or "")
        if not _is_pip_install_command(install_cmd) or _has_shell_meta(install_cmd):
            raise CliAppError("unsupported pip install command")
        tokens = shlex.split(install_cmd)
        args = tokens[2:] if tokens[:2] == ["pip", "install"] else tokens[4:]
        pip_available = self._pip_available()
        if pip_available:
            prefix = [sys.executable, "-m", "pip", "install"]
        elif shutil.which("uv"):
            prefix = ["uv", "pip", "install", "--python", sys.executable]
        else:
            raise CliAppError("pip is not available and uv is not installed")
        if update:
            if pip_available:
                prefix.extend(["--upgrade", "--force-reinstall"])
            else:
                prefix.extend(["--upgrade", "--reinstall"])
        return prefix + args

    def _pip_uninstall_argv(
        self,
        app: dict[str, Any],
        installed_entry: dict[str, Any] | None = None,
    ) -> list[str]:
        if self._pip_available():
            prefix = [sys.executable, "-m", "pip", "uninstall", "-y"]
        elif shutil.which("uv"):
            prefix = ["uv", "pip", "uninstall", "--python", sys.executable]
        else:
            raise CliAppError("pip is not available and uv is not installed")
        return prefix + self._pip_uninstall_packages(app, installed_entry)

    def _pip_uninstall_packages(
        self, app: dict[str, Any], installed_entry: dict[str, Any] | None = None,
    ) -> list[str]:
        distribution = str((installed_entry or {}).get("pip_distribution") or "").strip()
        if distribution:
            return [distribution]
        uninstall_cmd = str(app.get("uninstall_cmd") or "")
        packages = _pip_uninstall_args_from_command(uninstall_cmd)
        if packages:
            return packages
        package = str(app.get("pip_package") or "").strip() or self._pip_package_from_install(app)
        if not package:
            raise CliAppError("No pip package is recorded for this CLI app")
        return [package]

    def _npm_argv(self, app: dict[str, Any], action: str) -> list[str]:
        npm = shutil.which("npm")
        if not npm:
            raise CliAppError("npm is not installed")
        package = str(app.get("npm_package") or "")
        if not package:
            raise CliAppError("registry entry has no npm_package")
        if action == "install":
            return [npm, "install", "-g", package]
        if action == "update":
            return [npm, "install", "-g", package + "@latest"]
        return [npm, "uninstall", "-g", package]

    def _cleanup_stale_npm_install(self, app: dict[str, Any]) -> bool:
        npm = shutil.which("npm")
        package = str(app.get("npm_package") or "").strip()
        if not npm or not package or "/" in package or _SAFE_NPM_DIR_RE.match(package) is None:
            return False
        result = self._run_argv([npm, "root", "-g"], timeout=min(self.runtime.install_timeout, 30))
        if result.returncode != 0:
            return False
        root = Path(result.stdout.strip()).expanduser()
        try:
            root = root.resolve(strict=True)
        except OSError:
            return False
        targets = [root / package, *root.glob(f".{package}-*")]
        removed = False
        for target in targets:
            try:
                resolved = target.resolve(strict=False)
                if not is_path_within(resolved, root) or not target.is_dir():
                    continue
                shutil.rmtree(target)
                removed = True
            except OSError:
                continue
        return removed

    def _retry_stale_npm_install(
        self,
        app: dict[str, Any],
        argv: list[str],
        result: subprocess.CompletedProcess[str],
    ) -> subprocess.CompletedProcess[str]:
        output = f"{result.stderr}\n{result.stdout}"
        if "ENOTEMPTY" not in output or "rename" not in output:
            return result
        if not self._cleanup_stale_npm_install(app):
            return result
        return self._run_argv(argv, timeout=self.runtime.install_timeout)

    def _split_safe_command(self, app: dict[str, Any], key: str, expected: str) -> list[str]:
        command = str(app.get(key) or "")
        if not command:
            raise CliAppError(f"no {key} is defined for {app['name']}")
        if _has_shell_meta(command):
            raise CliAppError("script-style install commands are disabled in this MVP")
        try:
            argv = shlex.split(command)
        except ValueError as exc:
            raise CliAppError(f"invalid command: {exc}") from exc
        if not argv or argv[0] != expected:
            raise CliAppError(f"unsupported {expected} command")
        return argv

    def _argv_for_action(
        self,
        app: dict[str, Any],
        action: str,
        installed_entry: dict[str, Any] | None = None,
    ) -> list[str] | None:
        strategy = self._strategy(app)
        if strategy == "pip":
            if reason := application_package_blocked_reason():
                raise CliAppError(reason, status=409)
            if action == "install":
                return self._pip_install_argv(app)
            if action == "update":
                return self._pip_install_argv(app, update=True)
            return self._pip_uninstall_argv(app, installed_entry=installed_entry)
        if strategy == "npm":
            return self._npm_argv(app, action)
        if strategy == "brew":
            key = {"install": "install_cmd", "update": "update_cmd", "uninstall": "uninstall_cmd"}[action]
            return self._split_safe_command(app, key, "brew")
        if strategy == "uv":
            key = {"install": "install_cmd", "update": "update_cmd", "uninstall": "uninstall_cmd"}[action]
            argv = self._split_safe_command(app, key, "uv")
            # uv tool owns a separate environment. Other uv recipes can target this Python.
            isolated_tool = argv[1:3] in (["tool", "install"], ["tool", "upgrade"], ["tool", "uninstall"])
            if not isolated_tool and (reason := application_package_blocked_reason()):
                raise CliAppError(reason, status=409)
            return argv
        if strategy == "bundled":
            return None
        raise CliAppError("this CLI app uses an unsupported install strategy")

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

    def _installed_entry(self, app: dict[str, Any]) -> dict[str, Any]:
        entry_point = str(app.get("entry_point") or "")
        strategy = self._strategy(app)
        entry: dict[str, Any] = {
            "version": app.get("version") or "unknown",
            "entry_point": entry_point,
            "source": app.get("_source") or "extensions",
            "strategy": strategy,
            "installed_at": int(_now()),
        }
        for field in (
            "display_name",
            "category",
            "description",
            "requires",
            "logo_url",
            "brand_color",
        ):
            value = app.get(field)
            if value not in (None, ""):
                entry[field] = value
        resolved = shutil.which(entry_point) if entry_point else None
        if resolved:
            entry["entry_point_path"] = resolved
        if strategy == "pip":
            distribution = _console_script_distribution(entry_point)
            if distribution:
                entry["pip_distribution"] = distribution
        return entry

    def _fetch_skill_content(self, app: dict[str, Any]) -> str | None:
        skill_md = str(app.get("skill_md") or "").strip()
        if not skill_md:
            return None
        url = _skill_content_url(skill_md)
        if not url:
            return None
        try:
            response = httpx.get(url, timeout=15.0, follow_redirects=True)
            response.raise_for_status()
            text = response.text
        except Exception:
            return None
        if "SKILL.md" not in url and not text.lstrip().startswith("---"):
            return None
        return text if len(text) < 250_000 else None

    def _fallback_skill(self, app: dict[str, Any]) -> str:
        name = str(app.get("name") or "unknown")
        display = str(app.get("display_name") or name)
        entry = str(app.get("entry_point") or name)
        description = (_catalog_description(app) or f"Use {display} from nanobot.")[:1024]
        return f"""---
name: {_skill_name(name)}
description: {json.dumps(description, ensure_ascii=False)}
---

# {display}

Use this skill when the user asks nanobot to operate {display} through its installed CLI app.

If the user attached `@{name}` in chat, treat that as the selected app for the current turn.

## Commands

```bash
{entry} --help
{entry} --json --help
```

Prefer machine-readable output when the CLI supports `--json`.
"""

    def _with_nanobot_skill_note(self, content: str, app: dict[str, Any]) -> str:
        name = str(app.get("name") or "unknown")
        skill_name = _skill_name(name)
        metadata = parse_skill_metadata(content)
        if metadata is None or not valid_skill_metadata(metadata | {"name": skill_name}, skill_name):
            content = self._fallback_skill(app)
        content, replaced = re.subn(r"(?m)^name\s*:.*$", f"name: {skill_name}", content, count=1)
        if not replaced:
            content = content.replace("---\n", f"---\nname: {skill_name}\n", 1)
        marker = "<!-- nanobot-cli-app-note -->"
        if marker in content:
            return content
        note = f"""{marker}
## Nanobot execution

Use the `run_cli_app` tool with `name="{name}"` for command execution. Do not invoke this CLI through shell unless the user explicitly asks. Prefer this skill when Runtime Context mentions `@{name}` as a CLI App Attachment.
"""
        lines = content.splitlines(keepends=True)
        if lines and lines[0].strip() == "---":
            for index, line in enumerate(lines[1:], start=1):
                if line.strip() == "---":
                    return "".join(lines[: index + 1]) + "\n" + note + "\n" + "".join(lines[index + 1 :])
        return note + "\n" + content

    def install_skill(self, app: dict[str, Any]) -> Path:
        name = str(app["name"])
        path = self.workspace / _plugin_skill_relative_path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        content = self._fetch_skill_content(app) or self._fallback_skill(app)
        content = self._with_nanobot_skill_note(content, app)
        path.write_text(content, encoding="utf-8")
        plugin_root = path.parents[2]
        manifest = compact_dict({
            "$schema": AGENT_PLUGIN_SCHEMA,
            "name": _skill_name(str(app["name"])),
            "version": str(app.get("version") or ""),
            "description": _catalog_description(app),
        })
        _write_json(plugin_root / "plugin.json", manifest)
        legacy_dir = self.workspace / "skills" / _skill_name(str(app["name"]), legacy=True)
        if legacy_dir.is_dir():
            shutil.rmtree(legacy_dir)
        return path

    def remove_skill(self, name: str) -> None:
        plugin_root = (self.workspace / _plugin_skill_relative_path(name)).parents[2]
        if plugin_root.is_dir():
            shutil.rmtree(plugin_root)
        legacy_dir = self.workspace / "skills" / _skill_name(name, legacy=True)
        if legacy_dir.is_dir():
            shutil.rmtree(legacy_dir)

    def _detach_local_skill(self, name: str) -> None:
        # A local receipt does not confer ownership of a whole directory or a system package.
        plugin_skill = self.workspace / _plugin_skill_relative_path(name)
        legacy_skill = self.workspace / "skills" / _skill_name(name, legacy=True) / "SKILL.md"
        for path in (plugin_skill, legacy_skill):
            if not path.is_file() or path.resolve() != self.workspace.resolve() / path.relative_to(self.workspace):
                continue
            try:
                content = path.read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                continue
            if "<!-- nanobot-cli-app-note -->" not in content or f'name="{name}"' not in content:
                continue
            files = [path]
            if path == plugin_skill:
                manifest = path.parents[2] / "plugin.json"
                data = None if manifest.is_symlink() else _read_json(manifest)
                if not (
                    data and data.get("name") == _skill_name(name)
                    and data.get("$schema") == AGENT_PLUGIN_SCHEMA
                    and data.keys() <= {"$schema", "name", "version", "description"}
                ):
                    continue
                files.append(manifest)
            # Old receipts have no content hashes. Move wrappers out of discovery without losing edits.
            backup = Path(tempfile.mkdtemp(prefix=f".{_skill_name(name)}-detached-", dir=self.workspace))
            for file in files:
                file.rename(backup / file.name)
            for directory in path.parents[:3 if path == plugin_skill else 1]:
                with suppress(OSError):
                    directory.rmdir()

    def _record_install_result(
        self, app: dict[str, Any], message_template: str, verification: list[str],
    ) -> dict[str, Any]:
        from nanobot.agent.plugins import set_agent_plugin_enabled

        installed = self._load_installed()
        installed[str(app["name"])] = self._installed_entry(app)
        self._save_installed(installed)
        self.install_skill(app)
        set_agent_plugin_enabled(self.workspace, _skill_name(str(app["name"])), True)
        return self.payload() | {
            "last_action": {
                "ok": True,
                "message": message_template.format(display_name=app["display_name"]),
                "installed": True,
                "verification": verification,
            }
        }

    def _install_package(
        self, app: dict[str, Any], strategy: str, action: Literal["install", "update"],
    ) -> dict[str, Any]:
        argv = self._argv_for_action(app, action)
        assert argv is not None
        result = self._run_argv(argv, timeout=self.runtime.install_timeout)
        if action == "install" and strategy == "npm" and result.returncode != 0:
            result = self._retry_stale_npm_install(app, argv, result)
        if result.returncode != 0:
            raise CliAppError(_truncate(result.stderr or result.stdout or f"{action} failed"), status=500)
        return self._record_install_result(
            app,
            "Installed CLI for {display_name}." if action == "install" else "Updated CLI for {display_name}.",
            ["package_manager_ok", "state_recorded", "managed_paths_present"],
        )

    def install(self, name: str) -> dict[str, Any]:
        app = self.get_app(name)
        strategy = self._strategy(app)
        if not self._install_supported(app, strategy):
            raise CliAppError("this CLI app uses an unsupported install strategy")
        entry_point = str(app.get("entry_point") or "")
        if entry_point and shutil.which(entry_point):
            return self._record_install_result(
                app, "CLI for {display_name} is already available.",
                ["entry_point_available", "state_recorded", "managed_paths_present"],
            )
        if strategy == "bundled":
            detect_cmd = str(app.get("detect_cmd") or app.get("entry_point") or "")
            if detect_cmd and _command_exists(detect_cmd):
                return self._record_install_result(
                    app, "CLI for {display_name} is available.", ["entry_point_available", "state_recorded"],
                )
            note = app.get("install_notes") or f"{app['display_name']} is bundled with its parent app."
            raise CliAppError(str(note))
        return self._install_package(app, strategy, "install")

    def update(self, name: str) -> dict[str, Any]:
        name, entry = self._installed_record(self._load_installed(), name)
        if entry.get("source") != "extensions":
            raise CliAppError(f"'{name}' is managed locally. Update it outside nanobot.", status=409)
        app = self.get_app(name, force_refresh=True)
        strategy = self._strategy(app)
        if strategy == "bundled":
            return self._record_install_result(app, "Checked {display_name}.", ["state_recorded"])
        return self._install_package(app, strategy, "update")

    def uninstall(self, name: str, *, detach_only: bool = False) -> dict[str, Any]:
        installed = self._load_installed()
        name, installed_entry = self._installed_record(installed, name)
        cached = {app["name"]: app for app in self.catalog(cache_only=True)[0]}
        app = self._installed_app(name, installed_entry, cached)
        # A refresh between rendering and clicking Remove must never turn it into a package uninstall.
        if detach_only or app["_source"] == "local":
            self._detach_local_skill(name)
            del installed[name]
            self._save_installed(installed)
            return self.payload(cache_only=True) | {
                "last_action": {
                    "ok": True, "removed": True, "verification": ["state_absent"],
                    "message": f"Removed {name} from nanobot. No system packages were uninstalled.",
                }
            }
        strategy = self._strategy(app)
        entry_point = str(app.get("entry_point") or "").strip()
        managed_entry_path = str(installed_entry.get("entry_point_path") or "").strip()
        if strategy != "bundled":
            argv = self._argv_for_action(app, "uninstall", installed_entry=installed_entry)
            assert argv is not None
            result = self._run_argv(argv, timeout=self.runtime.install_timeout)
            if result.returncode != 0:
                raise CliAppError(_truncate(result.stderr or result.stdout or "uninstall failed"), status=500)
            still_managed = bool(managed_entry_path and Path(managed_entry_path).exists())
            still_available = bool(entry_point and shutil.which(entry_point))
            if still_managed or (not managed_entry_path and still_available):
                reason = (
                    f"the recorded entry point at {managed_entry_path} still exists"
                    if still_managed
                    else f"{entry_point} is still available on PATH"
                )
                message = (
                    f"Uninstall for {app['display_name']} completed, but {reason}, "
                    "so nanobot kept it installed."
                )
                invalidate_catalog_commands()
                return self.payload(cache_only=True) | {
                    "last_action": {
                        "ok": False,
                        "message": message,
                        "removed": False,
                        "still_available": True,
                        "verification_failed": ["entry_point_absent"],
                    }
                }
        else:
            still_available = bool(entry_point and shutil.which(entry_point))
        installed.pop(str(app["name"]), None)
        self._save_installed(installed)
        self.remove_skill(str(app["name"]))
        if strategy == "bundled" and still_available:
            message = (
                f"Removed {app['display_name']} from nanobot. {entry_point} "
                "is still available because it is managed outside nanobot."
            )
        elif still_available:
            message = (
                f"Uninstalled CLI for {app['display_name']}, but another {entry_point} "
                "is still available on PATH."
            )
        else:
            message = f"Uninstalled CLI for {app['display_name']}."
        return self.payload(cache_only=True) | {
            "last_action": {
                "ok": True,
                "message": message,
                "removed": True,
                "still_available": still_available,
                "verification": ["state_absent", "managed_paths_absent"]
                if still_available
                else ["entry_point_absent", "state_absent", "managed_paths_absent"],
            }
        }

    def test(self, name: str) -> dict[str, Any]:
        _, entry, resolved = self._installed_command(name)
        result = self._run_argv([resolved, "--help"], timeout=min(self.runtime.run_timeout, 30))
        ok = result.returncode == 0
        output = _truncate((result.stdout or result.stderr or "").strip(), 3000)
        return self.payload(cache_only=True) | {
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
