"""Explicit desktop imports. Discover profile data, never Python installations."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import sys
import tempfile
from collections.abc import Callable, Iterator
from contextlib import suppress
from dataclasses import dataclass
from functools import cache
from itertools import islice
from pathlib import Path
from typing import Any, cast
from uuid import NAMESPACE_URL, uuid5

from pydantic_settings import BaseSettings, PydanticBaseSettingsSource

from nanobot.config.schema import AgentDefaults, Config, ProvidersConfig
from nanobot.installation_lock import installation_state_dir
from nanobot.session.manager import SessionManager
from nanobot.session.sqlite_store import SqliteSessionStore
from nanobot.update_profiles import ProfileReceipt
from nanobot.utils.atomic_file import atomic_write_text, read_atomic_bytes
from nanobot.utils.helpers import load_bundled_template
from nanobot.webui import session_identity
from nanobot.webui.settings_services import WebUISettingsConfig
from nanobot.webui.transcript import session_display_facts

_PARTS = ("chats", "models", "memory", "skills")


def _local(path: Path) -> bool:
    return (path.is_absolute() and not str(path).startswith(("//", "\\\\")) and ".." not in path.parts
            and path.resolve() == path)


def _read(path: Path, limit: int) -> bytes:
    if not _local(path) or not path.is_file() or path.stat().st_size > limit:
        raise ValueError("Not a local profile file")
    raw = read_atomic_bytes(path, max_bytes=limit + 1)
    if len(raw) > limit:
        raise ValueError("Profile file too large")
    return raw


def _roots() -> dict[Path, str]:
    home = Path.home()
    roots = {home / ".nanobot": "nanobot"}
    if sys.platform == "darwin":
        base = home / "Library/Application Support"
        roots[base / "NanobotDev/data"] = "nanobot (dev)"
    elif sys.platform == "win32":
        base = Path(os.getenv("LOCALAPPDATA", home / "AppData/Local")) / "Programs"
    else:
        base = Path(os.getenv("XDG_DATA_HOME", home / ".local/share"))
        roots[base / "ai.nanobot.Desktop"] = "nanobot Desktop"
        roots[base / "ai.nanobot.Desktop.Beta"] = "nanobot (beta)"
        return roots
    roots[base / "Nanobot/data"] = "nanobot Desktop"
    roots[base / "NanobotBeta/data"] = "nanobot (beta)"
    return roots


def _secondary(path: Path) -> bool:
    # Workspace markers are untrusted. Classify lexically, never visit them.
    home = Path.home()
    temp = Path(tempfile.gettempdir())
    if path.is_relative_to(home):
        return (path.is_relative_to(home / ".codex") or path.is_relative_to(home / ".nanobot-worktrees")
                or (temp.is_relative_to(home) and path.is_relative_to(temp)))
    temporary = (temp, "/tmp", "/var/tmp", "/private/tmp", "/var/folders", "/private/var/folders")
    return any(path.is_relative_to(parent) for parent in temporary)


def _registered() -> Iterator[tuple[Path, Path]]:
    registry = installation_state_dir().parent
    if _local(registry):
        for entry in islice(registry.glob("*/profiles/*.json"), 1024):
            with suppress(OSError, RuntimeError, ValueError):
                receipt = ProfileReceipt.model_validate_json(_read(entry, 32768))
                if receipt.matches_file(entry) and entry.parents[1] == installation_state_dir(receipt.environment):
                    yield Path(receipt.data_dir), Path(receipt.config)


@dataclass
class Profile:
    root: Path
    config: Path
    sessions: Path | None
    workspace: Path


def _profiles(root: Path, config: Path) -> Iterator[Profile]:
    if not _local(root) or not root.is_dir() or not _local(config):
        return
    found = False
    sessions = root / "sessions"
    if _local(sessions) and sessions.is_dir():
        for folder in sessions.iterdir():
            if not re.fullmatch("[0-9a-f]{32}", folder.name) or not _local(folder):
                continue
            with suppress(OSError, ValueError):
                workspace = Path(_read(folder / ".workspace", 8192).decode().strip())
                if (folder / "sessions.sqlite3").is_file():
                    yield Profile(root, config, folder, workspace)
                    found = True
    if not found and config.is_file():
        yield Profile(root, config, None, root / "workspace")


class _FileConfig(Config):
    """Validate with the normal schema, but never fill in values from the desktop process."""

    @classmethod
    def settings_customise_sources(
        cls, settings_cls: type[BaseSettings], init_settings: PydanticBaseSettingsSource,
        *args: PydanticBaseSettingsSource, **kwargs: PydanticBaseSettingsSource,
    ) -> tuple[PydanticBaseSettingsSource, ...]:
        return (init_settings,)


def _models(config: Path) -> Config | None:
    # Only validate the selected fields. Loading a foreign config would resolve its environment references.
    with suppress(OSError, ValueError, TypeError, AttributeError):
        raw: dict[str, Any] = json.loads(_read(config, 4 << 20))
        defaults: dict[str, Any] = raw.get("agents", {}).get("defaults", {})
        fields = ("model", "provider", "modelPreset", "model_preset")
        data = {
            "agents": {"defaults": {k: v for k, v in defaults.items() if k in fields}},
            "providers": raw.get("providers", {}),
            "modelPresets": raw.get("modelPresets", raw.get("model_presets", {})),
        }
        if "${" not in json.dumps(data):
            source = _FileConfig.model_validate(data)
            if source.model_presets or source.providers != ProvidersConfig():
                return source
    return None


def _empty(config: Config) -> bool:
    defaults = config.agents.defaults
    return (not config.model_presets and config.providers == ProvidersConfig() and not defaults.model_preset
            and defaults.provider == "auto" and defaults.model == AgentDefaults().model)


def _install_models(target: Config, source: Config) -> None:
    if not _empty(target):
        raise ValueError("Already configured")
    target.providers = source.providers
    target.model_presets = source.model_presets
    defaults = target.agents.defaults
    defaults.model = source.agents.defaults.model
    defaults.provider = source.agents.defaults.provider
    defaults.model_preset = source.agents.defaults.model_preset


_MEMORY = Path("memory/MEMORY.md")


def _memory(path: Path) -> bytes:
    if not _local(path):
        raise ValueError("Invalid memory path")
    content = _read(path, 1 << 20) if path.exists() else b""
    template = load_bundled_template(_MEMORY.as_posix())
    return b"" if content.decode().strip() in ("", (template or "").strip()) else content


def _extras(profile: Profile, target: Path) -> dict[Path, bytes]:
    """Only standalone documents in this profile. Never follow an external workspace marker."""
    workspace = profile.workspace
    if workspace == target or not workspace.is_relative_to(profile.root) or not _local(workspace):
        return {}
    docs: dict[Path, bytes] = {}
    with suppress(ValueError, OSError):
        if (memory := _memory(workspace / _MEMORY)) and not _memory(target / _MEMORY):
            docs[_MEMORY] = memory
    skills = workspace / "skills"
    if _local(skills) and skills.is_dir() and _local(target / "skills"):
        for folder in sorted(skills.iterdir()):
            # Skip packages with code, references, or resources; a partial skill would be broken.
            if not re.fullmatch(r"[\w.-]{1,128}", folder.name) or folder.name.startswith("."):
                continue
            doc = Path("skills") / folder.name / "SKILL.md"
            if not _local(folder) or os.path.lexists(target / doc.parent) or not folder.is_dir():
                continue
            with suppress(ValueError, OSError):
                if list(folder.iterdir()) == [workspace / doc]:
                    skill = _read(workspace / doc, 256 << 10)
                    if skill.decode().strip():
                        docs[doc] = skill
            if len(docs) >= 128:
                break
    return docs


def _copy_extras(target: Path, docs: dict[Path, bytes], parts: list[object]) -> None:
    for path, data in docs.items():
        if path.parts[0] not in parts:
            continue
        dest = target / path
        if not _local(dest):
            raise ValueError("Invalid workspace path")
        if path.parts[0] == "skills":
            # Publish the whole skill at once. A failed write must not reserve its name.
            skills = target / "skills"
            skills.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=skills, prefix=".import-") as tmp:
                with (Path(tmp) / dest.name).open("xb") as stream:
                    stream.write(data)
                if os.path.lexists(dest.parent):
                    raise FileExistsError("Existing skill")
                Path(tmp).rename(dest.parent)
        else:
            if _memory(dest):
                raise ValueError("Existing memory")
            atomic_write_text(dest, data.decode())


def _import_key(row: sqlite3.Row) -> str:
    # Reuse a copy's identity when it travels through another installation.
    key: str = row["key"]
    if re.fullmatch(r"import_[0-9a-f]{32}", session_identity.webui_chat_id(key) or ""):
        return key
    identity = uuid5(NAMESPACE_URL, f"nanobot:{key}:{row['generation']}")
    return session_identity.webui_session_key(f"import_{identity.hex}")


@dataclass
class ImportPlan:
    preview: dict[str, Any]
    keys: dict[str, str]
    models: Config | None
    docs: dict[Path, bytes]


class LocalProfiles:
    def __init__(self, manager: SessionManager, settings: WebUISettingsConfig):
        self.manager = manager
        self.settings = settings
        self._secret = secrets.token_bytes()
        self._choices: dict[str, tuple[Profile, dict[str, str]]] = {}
        self._lock = asyncio.Lock()

    async def request(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        async with self._lock:
            if operation == "preview":
                path = payload.get("path", "")
                if not isinstance(path, str) or "\0" in path:
                    raise ValueError("Invalid profile directory")
                return {"profiles": await asyncio.to_thread(self.preview, path)}
            return await self.apply(payload)

    def _model_reader(self) -> Callable[[Path], Config | None]:
        # Share reads across workspaces, never credentials across scans.
        return cache(_models) if _empty(self.settings.load()) else lambda _: None

    def _inspect(
        self, profile: Profile, snapshot: SqliteSessionStore | None = None, *,
        known: frozenset[str] = frozenset(), read_models: Callable[[Path], Config | None] | None = None,
    ) -> ImportPlan:
        # Check filesystem identity too: the same installation can have multiple path spellings.
        if profile.root.samefile(self.manager.sessions_dir.parents[1]) or (
            self.settings.path.is_file() and profile.config.is_file() and profile.config.samefile(self.settings.path)
        ):
            raise ValueError("Cannot import the current profile")
        models = (read_models or self._model_reader())(profile.config)
        keys: dict[str, str] = {}
        existing = 0
        latest = ""
        digest = hmac.new(self._secret, repr(profile).encode(), hashlib.sha256)
        if models:
            digest.update(models.model_dump_json().encode())
        if profile.sessions:
            for row in SqliteSessionStore(profile.sessions).inspect_import(snapshot):
                old = row["key"]
                if row["draft"] or not row["conversation"]:
                    continue
                if not (session_identity.is_webui_session_key(old) or old.startswith("cli:")
                        or session_identity.channel_session_title(old)):
                    continue
                digest.update(repr(tuple(row)).encode())
                new = _import_key(row)
                if new in known:
                    existing += 1
                else:
                    keys[old] = new
                latest = max(latest, row["updated_at"])
        docs = _extras(profile, self.manager.workspace)
        for name, content in docs.items():
            digest.update(name.as_posix().encode())
            digest.update(hashlib.sha256(content).digest())
        preview = {
            "memory": _MEMORY in docs,
            "skills": sum(path.parts[0] == "skills" for path in docs),
            "id": digest.hexdigest(), "path": str(profile.root),
            "workspace": "" if profile.workspace == profile.root / "workspace" else str(profile.workspace),
            "chats": len(keys), "existing": existing, "latest": latest, "models": models is not None,
        }
        return ImportPlan(preview, keys, models, docs)

    def _candidates(self, path: str, names: dict[Path, str]) -> Iterator[Profile]:
        locations = [(root, root / "config.json") for root in ([Path(path)] if path else names)]
        if not path:
            locations = [*_registered(), *locations]
        for root, config in dict.fromkeys(locations):
            if root != self.manager.sessions_dir.parents[1] and config != self.settings.path:
                with suppress(OSError, RuntimeError, ValueError):
                    yield from _profiles(root, config)

    def preview(self, path: str) -> list[dict[str, Any]]:
        choices: dict[str, tuple[Profile, dict[str, str]]] = {}
        target = SqliteSessionStore(self.manager.sessions_dir)
        known = frozenset(map(_import_key, target.inspect_import())) if target.path.is_file() else frozenset[str]()
        names = _roots()
        read_models = self._model_reader()
        results: dict[Path, dict[str, Any]] = {}
        for profile in self._candidates(path, names):
            location = profile.sessions or profile.root
            if location in results:
                continue
            try:
                plan = self._inspect(profile, known=known, read_models=read_models)
            except (OSError, RuntimeError, ValueError, sqlite3.Error):
                continue
            item = plan.preview
            if any(item[part] for part in _PARTS):
                item["name"] = profile.workspace.name if item["workspace"] else names.get(profile.root, profile.root.name)
                item["other"] = _secondary(profile.root) or _secondary(profile.workspace)
                results[location] = item
                choices[item["id"]] = profile, plan.keys
        self._choices = choices
        return sorted(results.values(), key=lambda item: (item["chats"] > 0, item["latest"]), reverse=True)

    async def apply(self, payload: dict[str, Any]) -> dict[str, Any]:
        requested = payload.get("parts")
        token = payload.get("id")
        if not isinstance(token, str) or token not in self._choices or not isinstance(requested, list) or not requested:
            raise ValueError("Preview required")
        parts = cast(list[object], requested)
        profile, keys = self._choices[token]
        if "chats" in parts and not keys:
            raise ValueError("No new conversations")
        if not _local(profile.root) or (profile.sessions and not _local(profile.sessions)):
            raise ValueError("Source moved")
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = SqliteSessionStore(Path(tmp)) if "chats" in parts else None
            plan = await asyncio.to_thread(self._inspect, profile, snapshot)
            available = {part for part in _PARTS if plan.preview[part]}
            if plan.preview["id"] != token or not available.issuperset(parts):
                raise ValueError("Preview changed")
            # Only copy identities offered in this preview, even if a target was deleted since.
            count = await self.manager.state.import_conversations(
                snapshot, keys, history_projection=session_display_facts,
            ) if snapshot else 0
            if "models" in parts and (models := plan.models):
                await asyncio.to_thread(self.settings.update, lambda config: _install_models(config, models))
            if "memory" in parts or "skills" in parts:
                await asyncio.to_thread(_copy_extras, self.manager.workspace, plan.docs, parts)
            return {"chats": count, "models": "models" in parts}
