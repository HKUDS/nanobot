from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from collections.abc import Iterable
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

CLI_ANYTHING_REGISTRY_URL = "https://hkuds.github.io/CLI-Anything/registry.json"
CLI_ANYTHING_PUBLIC_REGISTRY_URL = "https://hkuds.github.io/CLI-Anything/public_registry.json"
CLI_ANYTHING_RAW_BASE = "https://raw.githubusercontent.com/HKUDS/CLI-Anything/main"
AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
NANOBOT_EXTENSION_REGISTRY_URL = "https://raw.githubusercontent.com/Re-bin/nanobot-extension/main/registry.json"
NANOBOT_EXTENSION_RAW_BASE = "https://raw.githubusercontent.com/Re-bin/nanobot-extension/main"
_CATALOG_SOURCES = (("harness", CLI_ANYTHING_REGISTRY_URL, CLI_ANYTHING_RAW_BASE, True),
    ("public", CLI_ANYTHING_PUBLIC_REGISTRY_URL, CLI_ANYTHING_RAW_BASE, True),
    ("extensions", NANOBOT_EXTENSION_REGISTRY_URL, NANOBOT_EXTENSION_RAW_BASE, False))
_MAX_TOOL_OUTPUT_CHARS = 12_000
_MAX_ARTIFACT_SCAN_PATHS = 4_000
_MAX_ARTIFACT_REPORT = 12
_SAFE_NAME_RE = re.compile(r"[^a-z0-9_-]+")
_SAFE_NPM_DIR_RE = re.compile(r"^[a-z0-9._-]+$", re.IGNORECASE)
_MENTION_RE = re.compile(r"(^|[\s([{])@([a-z0-9_-]+)\b", re.IGNORECASE)
_SHELL_META_CHARS = ("|", "&&", "||", ";", "$(", "`", ">", "<")
_ENDORSEMENT_WORD_RE = re.compile(r"\bofficial\s+", re.IGNORECASE)
_ARTIFACT_EXTENSIONS = frozenset({".csv", ".drawio", ".gif", ".html", ".jpeg", ".jpg", ".json", ".md",
    ".pdf", ".png", ".svg", ".txt", ".vsdx", ".webp", ".xml"})
_INLINE_ARTIFACT_EXTENSIONS = frozenset({".gif", ".jpeg", ".jpg", ".png", ".webp"})
_ARTIFACT_IGNORE_DIRS = frozenset({".git", ".hg", ".mypy_cache", ".nanobot", ".pytest_cache", ".ruff_cache",
    ".venv", "__pycache__", "build", "dist", "node_modules", "venv"})

class CliAppError(ValueError):
    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status

@dataclass(slots=True)
class CliAppsRuntimeConfig:
    install_timeout: int = 300
    run_timeout: int = 60
    catalog_ttl_seconds: int = 3600
_BRANDS: dict[str, tuple[str, str]] = {"1password-cli": ("1password", "#3B66BC"), "arcgis": ("arcgis", "#2C7AC3"),
    "arcgis-pro": ("arcgis", "#2C7AC3"), "audacity": ("audacity", "#0000CC"), "blender": ("blender", "#E87D0D"),
    "browser": ("googlechrome", "#4285F4"), "calibre": ("calibre", "#45B29D"), "chromadb": ("chroma", "#FFDE2D"),
    "comfyui": ("comfyui", "#111827"), "contentful": ("contentful", "#2478CC"), "dify": ("dify", "#155EEF"),
    "drawio": ("diagramsdotnet", "#F08705"), "elevenlabs": ("elevenlabs", "#000000"), "eth2-quickstart": ("ethereum",
    "#627EEA"), "firefly-iii": ("fireflyiii", "#CD5029"), "freecad": ("freecad", "#418FDE"),
    "generate-veo-video": ("googlegemini", "#8E75B2"), "gimp": ("gimp", "#5C5543"), "godot": ("godotengine",
    "#478CBF"), "hacker-feeds-cli": ("rss", "#FFA500"), "inkscape": ("inkscape", "#000000"), "intelwatch": ("intel",
    "#0071C5"), "iterm2": ("iterm2", "#000000"), "jimeng": ("bytedance", "#3C8CFF"), "joplin": ("joplin", "#1071D3"),
    "kdenlive": ("kdenlive", "#527EB2"), "krita": ("krita", "#3BABFF"), "libreoffice": ("libreoffice", "#18A303"),
    "mailchimp": ("mailchimp", "#FFE01B"), "mermaid": ("mermaid", "#FF3670"), "minimax": ("minimax", "#111827"),
    "musescore": ("musescore", "#1A70B8"), "n8n": ("n8n", "#EA4B71"), "notebooklm": ("googlenotebooklm", "#4285F4"),
    "obs-studio": ("obsstudio", "#302E31"), "obsidian": ("obsidian", "#7C3AED"), "ollama": ("ollama", "#000000"),
    "pm2": ("pm2", "#2B037A"), "qgis": ("qgis", "#589632"), "safari": ("safari", "#006CFF"), "sanity": ("sanity",
    "#F03E2F"), "sentry": ("sentry", "#362D59"), "sketch": ("sketch", "#F7B500"), "shopify": ("shopify", "#7AB55C"),
    "nsight-graphics": ("nvidia", "#76B900"), "unrealinsights": ("unrealengine", "#0E1128"),
    "ueatelier": ("unrealengine", "#0E1128"), "ve-twini": ("x", "#000000"), "wecom": ("wechat", "#07C160"),
    "suno": ("suno", "#000000"), "lldb": ("llvm", "#262D3A"), "android-cli": ("android", "#3DDC84"),
    "adguardhome": ("adguard", "#68BC71"), "zotero": ("zotero", "#CC2936"), "zoom": ("zoom", "#0B5CFF")}
_BRAND_DOMAINS: dict[str, tuple[str, str]] = {"3mf": ("3mf.io", "#00A1DE"), "anygen": ("anygen.io", "#111827"),
    "clibrowser": ("github.com/allthingssecurity/clibrowser", "#24292F"),
    "cloudanalyzer": ("github.com/rsasaki0109/CloudAnalyzer", "#2563EB"), "cloudcompare": ("cloudcompare.org",
    "#4D83C3"), "deployhq": ("deployhq.com", "#00A2D9"), "exa": ("exa.ai", "#111827"), "feishu": ("larksuite.com",
    "#00A5FF"), "inkstitch": ("inkstitch.org", "#222222"),
    "macrocli": ("github.com/HKUDS/CLI-Anything/tree/main/macrocli", "#24292F"), "mubu": ("mubu.com", "#16A085"),
    "nslogger": ("github.com/fpillet/NSLogger", "#24292F"), "novita": ("novita.ai", "#7C3AED"),
    "openscreen": ("openscreen.com", "#2563EB"), "py4csr": ("github.com/yanmingyu92/py4csr", "#24292F"),
    "quietshrink": ("github.com/achiya-automation/quietshrink", "#111827"), "renderdoc": ("renderdoc.org", "#2C7DB8"),
    "rms": ("rms.teltonika-networks.com", "#0054A6"), "sbox": ("sbox.game", "#F59E0B"),
    "seaclip": ("github.com/SeaClip-Lite/SeaClip", "#0284C7"), "shotcut": ("shotcut.org", "#3B82F6"),
    "slay-the-spire-ii": ("megacrit.com", "#B91C1C"), "stata": ("stata.com", "#1F4E79"),
    "unimol-tools": ("github.com/deepmodeling/Uni-Mol", "#4F46E5"),
    "videocaptioner": ("github.com/WEIFENG2333/VideoCaptioner", "#2563EB"), "wiremock": ("wiremock.org", "#FF6A00")}
_BRAND_ALIASES: dict[str, str] = {"1password": "1password-cli", "dify-workflow": "dify",
    "feishu-lark": "feishu", "lark-cli": "feishu", "minimax-cli": "minimax", "obsidian-cli": "obsidian",
    "obsidian-agent": "obsidian", "obsidian-agent-cli": "obsidian", "slay-the-spire-2": "slay-the-spire-ii",
    "slay-the-spire-ii": "slay-the-spire-ii", "unimol-tools": "unimol-tools", "unimol": "unimol-tools",
    "veo": "generate-veo-video"}
_BRAND_TRAILING_WORDS = ("cli", "workflow", "workflows", "app", "apps", "tool", "tools")

def _now() -> float: return time.time()

def _as_object_dict(value: object) -> dict[str, Any] | None:
    return cast(dict[str, Any], value) if isinstance(value, dict) else None

def _skill_name(name: str, *, legacy: bool = False) -> str:
    clean = _SAFE_NAME_RE.sub("-", name.lower()).strip("-")
    return f"cli-app-{(clean if legacy else clean.replace('_', '-')) or 'app'}"

def _plugin_skill_relative_path(name: str) -> str:
    return f"plugins/{(skill_name := _skill_name(name))}/skills/{skill_name}/SKILL.md"

def cli_app_skill_relative_path(workspace: Path, name: str) -> str:
    canonical, legacy = _plugin_skill_relative_path(name), f"skills/{_skill_name(name, legacy=True)}/SKILL.md"
    return legacy if not (workspace / canonical).is_file() and (workspace / legacy).is_file() else canonical

def _has_shell_meta(command: str) -> bool: return any(char in command for char in _SHELL_META_CHARS)

def _is_pip_install_command(command: str) -> bool:
    try:
        tokens = shlex.split(command)
    except ValueError:
        return False
    return (len(tokens) >= 3 and tokens[:2] == ["pip", "install"]) or (len(tokens) >= 5
        and tokens[1:4] == ["-m", "pip", "install"] and tokens[0] in {"python", "python3", sys.executable})

def _brand_key(value: str) -> str: return _SAFE_NAME_RE.sub("-", value.lower()).replace("_", "-").strip("-")

def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        return _as_object_dict(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, json.JSONDecodeError):
        return None

def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.{int(_now() * 1_000_000)}.tmp")
    try:
        tmp_path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()

def _safe_skill_path(value: str) -> str | None:
    if not value.startswith("skills/"):
        return None
    parts = value.split("/")
    return value if parts[-1] == "SKILL.md" and not any(part in {"", ".", ".."} for part in parts) else None

def _truncate(text: str, limit: int = _MAX_TOOL_OUTPUT_CHARS) -> str:
    return text if len(text) <= limit else f"{text[:limit]}\n\n... truncated {len(text) - limit} characters ..."

def _registry_data(response: httpx.Response) -> dict[str, Any]:
    response.raise_for_status()
    if (fetched := _as_object_dict(response.json())) is None:
        raise ValueError("registry response must be an object")
    return fetched

def _catalog_description(app: dict[str, Any]) -> str:
    return _ENDORSEMENT_WORD_RE.sub("", str(app.get("description") or "")).strip()

class CliAppManager:
    def __init__(self, *, workspace: Path, data_dir: Path | None = None,
        runtime: CliAppsRuntimeConfig | None = None) -> None:
        self.workspace = Path(workspace).expanduser()
        self.data_dir = Path(data_dir) if data_dir is not None else get_runtime_subdir("cli-apps")
        self.runtime = runtime or CliAppsRuntimeConfig()

    @property
    def installed_path(self) -> Path: return self.data_dir / "installed.json"

    def _cache_path(self, source: str) -> Path: return self.data_dir / f"{source}_registry_cache.json"

    def _cached_registry(self, cache_path: Path) -> tuple[dict[str, Any] | None, float]:
        if not (cached := _read_json(cache_path)) or (data := _as_object_dict(cached.get("data"))) is None:
            return None, 0.0
        try:
            cached_at = float(cached.get("_cached_at", 0))
        except (TypeError, ValueError):
            cached_at = 0.0
        return data, cached_at

    def _load_installed(self) -> dict[str, Any]:
        data = _read_json(self.installed_path) or {}
        return apps if (apps := _as_object_dict(data.get("apps"))) is not None else data

    def _save_installed(self, installed: dict[str, Any]) -> None:
        _write_json(self.installed_path, {"schema_version": 1, "apps": installed})
        invalidate_catalog_commands()

    def installed_names(self) -> list[str]: return sorted(str(name) for name in self._load_installed())

    def managed_plugin_owners(self) -> dict[Path, str]:
        return {(self.workspace / _plugin_skill_relative_path(name)).parents[2].resolve(): name
            for name in self.installed_names()}

    def installed_skill_aliases(self) -> dict[str, str]:
        return {legacy: canonical for name in self.installed_names()
            if (legacy := _skill_name(name, legacy=True)) != (canonical := _skill_name(name))}

    def _cache_within_ttl(self, cached_at: float) -> bool:
        return _now() - cached_at < self.runtime.catalog_ttl_seconds

    async def _fetch_registry_async(self, url: str, cache_path: Path, *, force_refresh: bool = False,
        ) -> dict[str, Any]:
        data, cached_at = await asyncio.to_thread(self._cached_registry, cache_path)
        if not force_refresh and data is not None and self._cache_within_ttl(cached_at):
            return data
        try:
            async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                fetched = _registry_data(await client.get(url))
        except Exception:
            if data is not None:
                return data
            raise
        await asyncio.to_thread(_write_json, cache_path, {"_cached_at": _now(), "data": fetched})
        return fetched

    async def refresh_catalog_cache(self, *, force_refresh: bool = False) -> None:
        for source, url, _raw_base, required in _CATALOG_SOURCES:
            try:
                await self._fetch_registry_async(url, self._cache_path(source), force_refresh=force_refresh)
            except Exception:
                if required:
                    raise

    def catalog(self, *, force_refresh: bool = False, cache_only: bool = False,
        ) -> tuple[list[dict[str, Any]], str | None]:
        apps_by_name: dict[str, dict[str, Any]] = {}
        updated_values: list[str] = []
        for source, url, raw_base, required in _CATALOG_SOURCES:
            cache_path = self._cache_path(source)
            try:
                registry, cached_at = self._cached_registry(cache_path)
                if cache_only:
                    if registry is None:
                        continue
                elif force_refresh or registry is None or not self._cache_within_ttl(cached_at):
                    try:
                        registry = _registry_data(httpx.get(url, timeout=15.0, follow_redirects=True))
                        _write_json(cache_path, {"_cached_at": _now(), "data": registry})
                    except Exception:
                        if registry is None:
                            raise
            except Exception:
                if required:
                    raise
                continue
            if (meta := _as_object_dict(registry.get("meta"))) is not None and isinstance(meta.get("updated"), str):
                updated_values.append(meta["updated"])
            for row in cast(Iterable[object], registry.get("clis", [])):
                if (raw_entry := _as_object_dict(row)) is None or not raw_entry.get("name"):
                    continue
                entry = {**raw_entry, "_source": source, "_raw_base": raw_base}
                key = str(entry["name"]).lower()
                if previous := apps_by_name.get(key):
                    prev_src = str(previous.get("_source") or source)
                    apps_by_name[key] = {**previous, **entry, "_source": prev_src if prev_src == source else f"{prev_src}+{source}"}
                else:
                    apps_by_name[key] = entry
        return list(apps_by_name.values()), max(updated_values) if updated_values else None

    def catalog_cache_fresh(self, *, include_optional: bool = False) -> bool:
        return all(data is not None and self._cache_within_ttl(cached_at)
            for source, _url, _raw_base, required in _CATALOG_SOURCES if required or include_optional
            for data, cached_at in (self._cached_registry(self._cache_path(source)),))

    def get_app(self, name: str, *, force_refresh: bool = False) -> dict[str, Any]:
        wanted = name.lower()
        if (app := next((a for a in self.catalog(force_refresh=force_refresh)[0]
                         if str(a.get("name", "")).lower() == wanted), None)) is not None:
            return app
        raise CliAppError(f"CLI app '{name}' not found", status=404)

    def mentioned_installed_apps(self, text: str) -> list[dict[str, str]]:
        if "@" not in text or not (installed := self._load_installed()):
            return []
        installed_by_name = {str(name).lower(): (str(name), _as_object_dict(data) or {})
            for name, data in installed.items()}
        seen: set[str] = set()
        mentions: list[dict[str, str]] = []
        for match in _MENTION_RE.finditer(text):
            if (wanted := str(match.group(2)).lower()) in seen or wanted not in installed_by_name:
                continue
            installed_name, data = installed_by_name[wanted]
            seen.add(wanted)
            mentions.append({"name": installed_name, "entry_point": str(data.get("entry_point") or ""),
                "source": str(data.get("source") or ""),
                "skill": cli_app_skill_relative_path(self.workspace, installed_name), "tool": "run_cli_app"})
        return mentions

    def _strategy(self, app: dict[str, Any]) -> str:
        package_manager = str(app.get("package_manager") or "").lower()
        if package_manager == "bundled" or str(app.get("install_strategy") or "").lower() == "bundled":
            return "bundled"
        if package_manager in {"npm", "brew", "uv", "pip"}:
            return package_manager
        return "npm" if app.get("npm_package") else "pip" if _is_pip_install_command(str(app.get("install_cmd") or "")) else "unsupported"

    def _install_supported(self, app: dict[str, Any], strategy: str) -> bool:
        return strategy != "unsupported" and not _has_shell_meta(str(app.get("install_cmd") or ""))

    def _app_payload(self, app: dict[str, Any], installed: dict[str, Any]) -> dict[str, Any]:
        name, entry_point, strategy = str(app["name"]), str(app.get("entry_point") or ""), self._strategy(app)
        install_supported, is_installed = self._install_supported(app, strategy), name in installed
        available = bool(entry_point and catalog_command_available(entry_point))
        status = ("installed" if is_installed and available else "missing" if is_installed
            else "unsupported" if not install_supported else "available" if available else "not_installed")
        declared_logo = str(app.get("logo_url") or "").strip()
        if declared_logo.startswith(("https://", "/")):
            logo_url, brand_color = declared_logo, str(app.get("brand_color") or "").strip() or None
        else:
            logo_url = brand_color = None
            seen_brands: set[str] = set()
            for value in (str(app.get("name") or ""), str(app.get("display_name") or ""),
                          entry_point.removeprefix("cli-anything-")):
                key = _brand_key(value)
                while key and key not in seen_brands:
                    seen_brands.add(key)
                    alias = _BRAND_ALIASES.get(key, key)
                    if brand := _BRANDS.get(alias):
                        logo_url, brand_color = f"https://cdn.simpleicons.org/{brand[0]}/{brand[1].lstrip('#')}", brand[1]
                        break
                    if domain_brand := _BRAND_DOMAINS.get(alias):
                        logo_url, brand_color = f"https://www.google.com/s2/favicons?domain={domain_brand[0]}&sz=64", domain_brand[1]
                        break
                    parts = key.split("-")
                    if len(parts) <= 1 or parts[-1] not in _BRAND_TRAILING_WORDS:
                        break
                    key = "-".join(parts[:-1])
                if logo_url is not None:
                    break
        display_name, category = app.get("display_name") or name, app.get("category") or "uncategorized"
        description, source = _catalog_description(app), str(app.get("_source") or "harness")
        if strategy == "npm":
            pkg_ref: dict[str, Any] | None = compact_dict({"manager": strategy, "name": str(app.get("npm_package") or "").strip()})
        elif strategy in {"pip", "brew", "uv"}:
            try:
                uninstall = (self._pip_uninstall_packages(app) if self._pip_available() or catalog_command_available("uv") else None) if strategy == "pip" else self._argv_for_action(app, "uninstall")
            except CliAppError:
                uninstall = None
            pkg_ref = compact_dict({"manager": strategy, "name": uninstall[-1] if uninstall else ""})
        else:
            pkg_ref = None
        registry, manifest_source = ("nanobot-extension", "nanobot-extension") if source == "extensions" else ("cli-anything", f"cli-anything:{source}")
        plugin_path = f"plugins/{_skill_name(name)}"
        manifest = app_manifest(app_id=name, display_name=str(display_name), version=str(app.get("version") or ""),
            description=description, category=str(category), source=manifest_source, logo_url=logo_url, brand_color=brand_color,
            capabilities=[compact_dict({"type": "cli", "entry_point": entry_point, "package": pkg_ref}),
                          {"type": "skill", "path": _plugin_skill_relative_path(name)}],
            install=compact_dict({"supported": install_supported, "strategy": strategy, "managed_paths": [plugin_path],
                                  "verification": ["entry_point_available"] if entry_point else []}),
            remove=compact_dict({"supported": strategy != "unsupported", "strategy": strategy, "managed_paths": [plugin_path],
                "verification": ["package_manager_ok", "entry_point_absent", "managed_paths_absent"]
                if strategy not in {"bundled", "unsupported"} else ["nanobot_state_absent", "managed_paths_absent"]}),
            trust={"registry": registry, "level": "catalog", "review_status": "catalog_entry"})
        return {"name": name, "display_name": display_name, "category": category, "description": description,
            "requires": app.get("requires") or "", "source": source, "entry_point": entry_point,
            "install_supported": install_supported, "installed": is_installed, "available": available,
            "status": status, "logo_url": logo_url, "brand_color": brand_color,
            "skill_installed": (self.workspace / cli_app_skill_relative_path(self.workspace, name)).is_file(),
            "manifest": manifest}

    def payload(self, *, force_refresh: bool = False, cache_only: bool = False) -> dict[str, Any]:
        apps, updated = self.catalog(force_refresh=force_refresh, cache_only=cache_only)
        installed = self._load_installed()
        rows = sorted((self._app_payload(app, installed) for app in apps),
            key=lambda item: (str(item["category"]), str(item["display_name"]).lower()))
        return {"apps": rows, "installed_count": sum(1 for item in rows if item["installed"]),
            "catalog_updated_at": updated}

    def installed_payload(self) -> dict[str, Any]:
        installed = self._load_installed()
        cached_by_name = {str(app.get("name") or "").lower(): app for app in self.catalog(cache_only=True)[0] if app.get("name")}
        rows: list[dict[str, Any]] = []
        for name, raw_entry in sorted(installed.items()):
            entry, cached_app = _as_object_dict(raw_entry) or {}, cached_by_name.get(str(name).lower(), {})
            rows.append(self._app_payload({"name": str(name),
                "display_name": str(cached_app.get("display_name") or entry.get("display_name") or name),
                "category": str(cached_app.get("category") or entry.get("category") or "installed"),
                "description": str(cached_app.get("description") or entry.get("description") or ""),
                "requires": str(cached_app.get("requires") or entry.get("requires") or ""),
                "_source": str(entry.get("source") or "local"), "entry_point": str(entry.get("entry_point") or ""),
                "package_manager": str(entry.get("strategy") or "bundled"),
                "logo_url": cached_app.get("logo_url") or entry.get("logo_url"),
                "brand_color": cached_app.get("brand_color") or entry.get("brand_color")}, installed))
        return {"apps": rows, "installed_count": len(rows), "catalog_updated_at": None}

    @staticmethod
    def _pip_available() -> bool:
        from importlib.util import find_spec
        return find_spec("pip") is not None

    def _pip_install_argv(self, app: dict[str, Any], *, update: bool = False) -> list[str]:
        install_cmd = str(app.get("install_cmd") or "")
        if not _is_pip_install_command(install_cmd) or _has_shell_meta(install_cmd):
            raise CliAppError("unsupported pip install command")
        tokens = shlex.split(install_cmd)
        args = tokens[2:] if tokens[:2] == ["pip", "install"] else tokens[4:]
        if pip_available := self._pip_available():
            prefix = [sys.executable, "-m", "pip", "install"]
        elif shutil.which("uv"):
            prefix = ["uv", "pip", "install", "--python", sys.executable]
        else:
            raise CliAppError("pip is not available and uv is not installed")
        if update:
            prefix.extend(["--upgrade", "--force-reinstall" if pip_available else "--reinstall"])
        return prefix + args

    def _pip_uninstall_packages(self, app: dict[str, Any], installed_entry: dict[str, Any] | None = None,
        ) -> list[str]:
        if distribution := str((installed_entry or {}).get("pip_distribution") or "").strip():
            return [distribution]
        uninstall_cmd = str(app.get("uninstall_cmd") or "")
        if uninstall_cmd and not _has_shell_meta(uninstall_cmd):
            try:
                tokens = shlex.split(uninstall_cmd)
            except ValueError:
                tokens = []
            uargs = (tokens[2:] if tokens[:2] == ["pip", "uninstall"]
                else tokens[4:] if len(tokens) >= 5 and tokens[1:4] == ["-m", "pip", "uninstall"]
                and tokens[0] in {"python", "python3", sys.executable} else None)
            if uargs is not None:
                packages = [arg for arg in uargs if arg not in {"-y", "--yes"}]
                if packages and not any(arg.startswith("-") for arg in packages):
                    return packages
        package = str(app.get("pip_package") or "").strip()
        if not package:
            try:
                itokens = shlex.split(str(app.get("install_cmd") or ""))
            except ValueError:
                itokens = []
            iargs = (itokens[2:] if itokens[:2] == ["pip", "install"]
                else itokens[4:] if len(itokens) >= 5 and itokens[1:4] == ["-m", "pip", "install"] else [])
            iargs = [arg for arg in iargs if not arg.startswith("-")]
            if len(iargs) == 1 and not iargs[0].startswith("git+"):
                package = iargs[0]
        if not package:
            entry_point = str(app.get("entry_point") or "").strip()
            package = entry_point if entry_point.startswith("cli-anything-") else f"cli-anything-{_brand_key(str(app['name']))}"
        return [package]

    def _split_safe_command(self, app: dict[str, Any], key: str, expected: str) -> list[str]:
        if not (command := str(app.get(key) or "")):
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

    def _argv_for_action(self, app: dict[str, Any], action: str,
        installed_entry: dict[str, Any] | None = None) -> list[str] | None:
        if (strategy := self._strategy(app)) == "pip":
            if reason := application_package_blocked_reason():
                raise CliAppError(reason, status=409)
            if action in {"install", "update"}:
                return self._pip_install_argv(app, update=action == "update")
            if self._pip_available():
                prefix = [sys.executable, "-m", "pip", "uninstall", "-y"]
            elif shutil.which("uv"):
                prefix = ["uv", "pip", "uninstall", "--python", sys.executable]
            else:
                raise CliAppError("pip is not available and uv is not installed")
            return prefix + self._pip_uninstall_packages(app, installed_entry)
        if strategy == "npm":
            if not (npm := shutil.which("npm")):
                raise CliAppError("npm is not installed")
            if not (package := str(app.get("npm_package") or "")):
                raise CliAppError("registry entry has no npm_package")
            return [npm, "install", "-g", package if action == "install" else f"{package}@latest"] if action != "uninstall" else [npm, "uninstall", "-g", package]
        if strategy in {"brew", "uv"}:
            argv = self._split_safe_command(app, f"{action}_cmd", strategy)
            if strategy == "uv" and argv[1:3] not in (["tool", "install"], ["tool", "upgrade"], ["tool", "uninstall"]):
                if reason := application_package_blocked_reason():
                    raise CliAppError(reason, status=409)
            return argv
        if strategy == "bundled":
            return None
        raise CliAppError("this CLI app uses an unsupported install strategy")

    def _subprocess_env(self) -> dict[str, str]:
        if sys.platform == "win32":
            sr = os.environ.get("SYSTEMROOT", r"C:\Windows")
            return {'SYSTEMROOT': sr, 'COMSPEC': os.environ.get('COMSPEC', f'{sr}\\system32\\cmd.exe'), 'USERPROFILE': os.environ.get('USERPROFILE', ''), 'HOMEDRIVE': os.environ.get('HOMEDRIVE', 'C:'), 'HOMEPATH': os.environ.get('HOMEPATH', '\\'), 'TEMP': os.environ.get('TEMP', f'{sr}\\Temp'), 'TMP': os.environ.get('TMP', f'{sr}\\Temp'), 'PATHEXT': os.environ.get('PATHEXT', '.COM;.EXE;.BAT;.CMD'), 'PATH': os.environ.get('PATH', f'{sr}\\system32;{sr}'), 'PYTHONUNBUFFERED': '1'}
        env = {"HOME": os.environ.get("HOME", "/tmp"), "LANG": os.environ.get("LANG", "C.UTF-8"),
            "TERM": os.environ.get("TERM", "dumb"), "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "PYTHONUNBUFFERED": "1"}
        if "XDG_RUNTIME_DIR" in os.environ:
            env["XDG_RUNTIME_DIR"] = os.environ["XDG_RUNTIME_DIR"]
        return env

    def _run_argv(self, argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
        command = subprocess.list2cmdline(argv)
        logger.info("CLI Apps: running {}", command)
        result = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout, env=self._subprocess_env())
        logger.info("CLI Apps: command exited with code {}: {}", result.returncode, command)
        if output := (result.stderr or result.stdout or "").strip():
            logger.info("CLI Apps command output:\n{}", _truncate(output, 4000))
        return result

    def _fetch_skill_content(self, app: dict[str, Any]) -> str | None:
        if not (skill_md := str(app.get("skill_md") or "").strip()):
            return None
        raw_base = str(app.get("_raw_base") or CLI_ANYTHING_RAW_BASE).rstrip("/")
        if safe_path := _safe_skill_path(skill_md):
            url: str | None = f"{raw_base}/{safe_path}"
        else:
            parsed = urlparse(skill_md)
            raw_prefix = raw_base + "/"
            url = (skill_md if parsed.scheme == "https" and parsed.netloc == "raw.githubusercontent.com"
                and skill_md.startswith(raw_prefix) and _safe_skill_path(skill_md.removeprefix(raw_prefix)) else None)
        if not url:
            return None
        try:
            response = httpx.get(url, timeout=15.0, follow_redirects=True)
            response.raise_for_status()
            text = response.text
        except Exception:
            return None
        return None if "SKILL.md" not in url and not text.lstrip().startswith("---") else text if len(text) < 250000 else None

    def _fallback_skill(self, app: dict[str, Any]) -> str:
        name = str(app.get("name") or "unknown")
        display = str(app.get("display_name") or name)
        entry = str(app.get("entry_point") or f"cli-anything-{name}")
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

    def install_skill(self, app: dict[str, Any]) -> None:
        name = str(app["name"])
        skill_name = _skill_name(name)
        path = self.workspace / _plugin_skill_relative_path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        content = self._fetch_skill_content(app) or self._fallback_skill(app)
        metadata = parse_skill_metadata(content)
        if metadata is None or not valid_skill_metadata(metadata | {"name": skill_name}, skill_name):
            content = self._fallback_skill(app)
        content, replaced = re.subn(r"(?m)^name\s*:.*$", f"name: {skill_name}", content, count=1)
        if not replaced:
            content = content.replace("---\n", f"---\nname: {skill_name}\n", 1)
        if (marker := "<!-- nanobot-cli-app-note -->") not in content:
            note = f"""{marker}
## Nanobot execution

Use the `run_cli_app` tool with `name="{name}"` for command execution. Do not invoke this CLI through shell unless the user explicitly asks. Prefer this skill when Runtime Context mentions `@{name}` as a CLI App Attachment.
"""
            lines = content.splitlines(keepends=True)
            close = next((i for i, line in enumerate(lines[1:], 1) if line.strip() == "---"), None) if lines and lines[0].strip() == "---" else None
            content = ("".join(lines[: close + 1]) + "\n" + note + "\n" + "".join(lines[close + 1 :])
                if close is not None else note + "\n" + content)
        path.write_text(content, encoding="utf-8")
        _write_json(path.parents[2] / "plugin.json", compact_dict({"$schema": AGENT_PLUGIN_SCHEMA,
            "name": skill_name, "version": str(app.get("version") or ""), "description": _catalog_description(app)}))
        if (legacy_dir := self.workspace / "skills" / _skill_name(name, legacy=True)).is_dir():
            shutil.rmtree(legacy_dir)

    def remove_skill(self, name: str) -> None:
        for directory in ((self.workspace / _plugin_skill_relative_path(name)).parents[2],
                          self.workspace / "skills" / _skill_name(name, legacy=True)):
            if directory.is_dir():
                shutil.rmtree(directory)

    def _record_install_result(self, app: dict[str, Any], message_template: str, verification: list[str],
        ) -> dict[str, Any]:
        from nanobot.agent.plugins import set_agent_plugin_enabled
        name, entry_point, strategy = str(app["name"]), str(app.get("entry_point") or ""), self._strategy(app)
        entry: dict[str, Any] = {"version": app.get("version") or "unknown", "entry_point": entry_point,
            "source": app.get("_source") or "harness", "strategy": strategy, "installed_at": int(_now()),
            **{f: v for f in ("display_name", "category", "description", "requires", "logo_url", "brand_color")
               if (v := app.get(f)) not in (None, "")}}
        if resolved := (shutil.which(entry_point) if entry_point else None):
            entry["entry_point_path"] = resolved
        if strategy == "pip" and entry_point:
            try:
                distributions = importlib_metadata.distributions()
            except Exception:
                distributions = ()
            for dist in distributions:
                try:
                    eps = dist.entry_points
                except Exception:
                    continue
                if any(item.group == "console_scripts" and item.name == entry_point for item in eps):
                    try:
                        dist_name: object = cast(Any, dist.metadata).get("Name")
                    except Exception:
                        dist_name = None
                    if resolved_dist := str(dist_name or cast(object, getattr(dist, "name", "")) or "").strip():
                        entry["pip_distribution"] = resolved_dist
                    break
        installed = self._load_installed()
        installed[name] = entry
        self._save_installed(installed)
        self.install_skill(app)
        set_agent_plugin_enabled(self.workspace, _skill_name(name), True)
        return self.payload() | {"last_action": {"ok": True,
            "message": message_template.format(display_name=app["display_name"]), "installed": True,
            "verification": verification}}

    def _install_package(self, app: dict[str, Any], strategy: str, action: Literal["install", "update"],
        ) -> dict[str, Any]:
        argv = self._argv_for_action(app, action)
        assert argv is not None
        result = self._run_argv(argv, timeout=self.runtime.install_timeout)
        if action == "install" and strategy == "npm" and result.returncode != 0:
            output = f"{result.stderr}\n{result.stdout}"
            npm, package = shutil.which("npm"), str(app.get("npm_package") or "").strip()
            if "ENOTEMPTY" in output and "rename" in output and npm and package and "/" not in package and _SAFE_NPM_DIR_RE.match(package):
                root_res = self._run_argv([npm, "root", "-g"], timeout=min(self.runtime.install_timeout, 30))
                if root_res.returncode == 0:
                    try:
                        root = Path(root_res.stdout.strip()).expanduser().resolve(strict=True)
                    except OSError:
                        root = None
                    if root is not None:
                        removed = False
                        for target in (root / package, *root.glob(f".{package}-*")):
                            try:
                                if is_path_within(target.resolve(strict=False), root) and target.is_dir():
                                    shutil.rmtree(target)
                                    removed = True
                            except OSError:
                                continue
                        if removed:
                            result = self._run_argv(argv, timeout=self.runtime.install_timeout)
        if result.returncode != 0:
            raise CliAppError(_truncate(result.stderr or result.stdout or f"{action} failed"), status=500)
        return self._record_install_result(app,
            "Installed CLI for {display_name}." if action == "install" else "Updated CLI for {display_name}.",
            ["package_manager_ok", "state_recorded", "managed_paths_present"])

    def install(self, name: str) -> dict[str, Any]:
        app = self.get_app(name)
        strategy = self._strategy(app)
        if not self._install_supported(app, strategy):
            raise CliAppError("this CLI app uses an unsupported install strategy")
        entry_point = str(app.get("entry_point") or "")
        if entry_point and shutil.which(entry_point):
            return self._record_install_result(app, "CLI for {display_name} is already available.",
                ["entry_point_available", "state_recorded", "managed_paths_present"])
        if strategy == "bundled":
            if detect_cmd := str(app.get("detect_cmd") or entry_point):
                try:
                    parts = shlex.split(detect_cmd)
                except ValueError:
                    parts = []
                if parts and shutil.which(parts[0]) is not None:
                    return self._record_install_result(
                        app, "CLI for {display_name} is available.", ["entry_point_available", "state_recorded"])
            raise CliAppError(str(app.get("install_notes") or f"{app['display_name']} is bundled with its parent app."))
        return self._install_package(app, strategy, "install")

    def update(self, name: str) -> dict[str, Any]:
        app = self.get_app(name, force_refresh=True)
        if str(app["name"]) not in self._load_installed():
            raise CliAppError("CLI app is not installed")
        if (strategy := self._strategy(app)) == "bundled":
            return self._record_install_result(app, "Checked {display_name}.", ["state_recorded"])
        return self._install_package(app, strategy, "update")

    def uninstall(self, name: str) -> dict[str, Any]:
        app, installed = self.get_app(name), self._load_installed()
        if (app_name := str(app["name"])) not in installed:
            raise CliAppError("CLI app is not installed")
        installed_entry = _as_object_dict(installed.get(app_name)) or {}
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
                reason = (f"the recorded entry point at {managed_entry_path} still exists" if still_managed
                    else f"{entry_point} is still available on PATH")
                invalidate_catalog_commands()
                return self.payload() | {"last_action": {"ok": False,
                    "message": f"Uninstall for {app['display_name']} completed, but {reason}, so nanobot kept it installed.",
                    "removed": False, "still_available": True, "verification_failed": ["entry_point_absent"]}}
        else:
            still_available = bool(entry_point and shutil.which(entry_point))
        installed.pop(app_name, None)
        self._save_installed(installed)
        self.remove_skill(app_name)
        message = (f"Removed {app['display_name']} from nanobot. {entry_point} is still available because it is managed outside nanobot."
            if strategy == "bundled" and still_available
            else f"Uninstalled CLI for {app['display_name']}, but another {entry_point} is still available on PATH."
            if still_available else f"Uninstalled CLI for {app['display_name']}.")
        return self.payload() | {"last_action": {"ok": True, "message": message, "removed": True,
            "still_available": still_available, "verification": ["state_absent", "managed_paths_absent"]
            if still_available else ["entry_point_absent", "state_absent", "managed_paths_absent"]}}

    def test(self, name: str) -> dict[str, Any]:
        app = self.get_app(name)
        entry = str(app.get("entry_point") or "")
        if not entry or not (resolved := shutil.which(entry)):
            raise CliAppError(f"{entry or name} is not available on PATH")
        result = self._run_argv([resolved, "--help"], timeout=min(self.runtime.run_timeout, 30))
        return self.payload() | {"last_action": {"ok": result.returncode == 0,
            "message": f"{entry} --help exited {result.returncode}",
            "output": _truncate((result.stdout or result.stderr or "").strip(), 3000)}}

    def _artifact_snapshot(self, cwd: Path) -> dict[Path, tuple[int, int]]:
        if not cwd.is_dir():
            return {}
        snapshot: dict[Path, tuple[int, int]] = {}
        stack, scanned = [cwd], 0
        while stack and scanned < _MAX_ARTIFACT_SCAN_PATHS:
            try:
                entries = sorted(stack.pop().iterdir(), key=lambda path: path.name.lower())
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
                    elif path.is_file() and path.suffix.lower() in _ARTIFACT_EXTENSIONS:
                        stat = (resolved := path.resolve(strict=False)).stat()
                        snapshot[resolved] = (stat.st_mtime_ns, stat.st_size)
                except OSError:
                    continue
        return snapshot

    def run(self, name: str, args: list[str] | None = None, *, json_output: bool = False,
        working_dir: str | None = None, timeout: int | None = None, restrict_to_workspace: bool = False) -> str:
        app, installed = self.get_app(name), self._load_installed()
        if (app_name := str(app["name"])) not in installed:
            raise CliAppError(f"CLI app '{name}' is not installed")
        cwd = (Path(working_dir).expanduser() if working_dir else self.workspace).resolve(strict=False)
        if restrict_to_workspace and not is_path_within(cwd, self.workspace.resolve(strict=False)):
            raise CliAppError("working_dir is outside the configured workspace")
        entry = str(installed[app_name].get("entry_point") or app.get("entry_point") or "")
        if not entry or not (resolved := shutil.which(entry)):
            raise CliAppError(f"{entry or name} is not available on PATH")
        clean_args = [str(arg) for arg in (args or [])]
        if json_output and "--json" not in clean_args:
            clean_args = ["--json", *clean_args]
        effective_timeout = max(1, min(timeout or self.runtime.run_timeout, 600))
        artifact_snapshot = self._artifact_snapshot(cwd)
        try:
            result = subprocess.run([resolved, *clean_args], cwd=str(cwd), capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=effective_timeout, env=self._subprocess_env())
        except subprocess.TimeoutExpired:
            return f"CLI app '{name}' timed out after {effective_timeout}s"
        output = [f"CLI app '{name}' exited {result.returncode}.",
            f"Command: {entry} {' '.join(shlex.quote(arg) for arg in clean_args)}".rstrip()]
        if result.stdout:
            output.append("\nSTDOUT:\n" + result.stdout.rstrip())
        if result.stderr:
            output.append("\nSTDERR:\n" + result.stderr.rstrip())
        changed = sorted(((stamp[0], path) for path, stamp in self._artifact_snapshot(cwd).items()
                          if artifact_snapshot.get(path) != stamp),
                         key=lambda item: (item[0], item[1].name.lower()))[-_MAX_ARTIFACT_REPORT:]
        if artifacts := [path for _, path in changed]:
            lines: list[str] = []
            for path in artifacts:
                try:
                    rel = path.relative_to(cwd).as_posix()
                except ValueError:
                    rel = path.name
                try:
                    size = path.stat().st_size
                    size_str = f"{size} B" if size < 1024 else f"{size / 1024:.1f} KB" if size < 1024 * 1024 else f"{size / (1024 * 1024):.1f} MB"
                except OSError:
                    size_str = "unknown size"
                ext = path.suffix.lower()
                kind = "previewable image" if ext in _INLINE_ARTIFACT_EXTENSIONS else ext.lstrip(".") or "file"
                lines.append(f"- {rel} ({kind}, {size_str})")
            output.append("\nArtifacts created or updated:\n" + "\n".join(lines))
            if any(path.suffix.lower() in _INLINE_ARTIFACT_EXTENSIONS for path in artifacts):
                output.append("\nTo show a preview in WebUI, reference a raster artifact with Markdown "
                    "using its workspace-relative path, for example `![diagram](diagram.png)`.")
        return _truncate("\n".join(output))
