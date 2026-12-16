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
from collections.abc import Iterator
from contextlib import suppress
from dataclasses import dataclass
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
from nanobot.utils.atomic_file import read_atomic_bytes
from nanobot.webui import session_identity
from nanobot.webui.settings_services import WebUISettingsConfig
from nanobot.webui.transcript import session_display_facts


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


def _import_key(row: sqlite3.Row) -> str:
    # Reuse a copy's identity when it travels through another installation.
    key: str = row["key"]
    if re.fullmatch(r"import_[0-9a-f]{32}", session_identity.webui_chat_id(key) or ""):
        return key
    identity = uuid5(NAMESPACE_URL, f"nanobot:{key}:{row['generation']}")
    return session_identity.webui_session_key(f"import_{identity.hex}")


def _workspaces(
    root: Path, known: set[str],
) -> Iterator[tuple[Path | None, Path, list[sqlite3.Row], dict[str, str]]]:
    sessions = root / "sessions"
    found = False
    try:
        folders = list(sessions.iterdir()) if _local(sessions) else []
    except (OSError, RuntimeError):
        folders = []
    for folder in folders:
        if not re.fullmatch("[0-9a-f]{32}", folder.name) or not _local(folder):
            continue
        with suppress(OSError, RuntimeError, ValueError, sqlite3.Error):
            workspace = Path(_read(folder / ".workspace", 8192).decode().strip())
            rows = _chats(folder)
            keys = {r["key"]: key for r in rows if (key := _import_key(r)) not in known}
            if keys:
                found = True
                yield folder, workspace, rows, keys
    if not found:  # Offer installation-wide model settings once, not once per empty workspace.
        yield None, root / "workspace", [], {}


def _chats(folder: Path, snapshot: SqliteSessionStore | None = None) -> list[sqlite3.Row]:
    return [
        row for row in SqliteSessionStore(folder).inspect_import(snapshot)
        if row["conversation"] and not row["draft"] and (
            session_identity.is_webui_session_key(row["key"]) or row["key"].startswith("cli:")
            or session_identity.channel_session_title(row["key"])
        )
    ]


def _revision(rows: list[sqlite3.Row]) -> bytes:
    digest = hashlib.sha256()
    for row in rows:
        digest.update(repr(tuple(row)).encode())
    return digest.digest()


def _model_revision(config: Config | None) -> bytes | None:
    return hashlib.sha256(config.model_dump_json().encode()).digest() if config else None


@dataclass
class Choice:
    root: Path
    config: Path
    folder: Path | None
    keys: dict[str, str]
    chats: bytes
    models: bytes | None


class LocalProfiles:
    def __init__(self, manager: SessionManager, settings: WebUISettingsConfig):
        self.manager = manager
        self.settings = settings
        self._secret = secrets.token_bytes()
        self._choices: dict[str, Choice] = {}
        self._lock = asyncio.Lock()

    async def request(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        async with self._lock:
            if operation == "preview":
                return {"profiles": await asyncio.to_thread(self.preview, payload.get("path", ""))}
            return await self.apply(payload)

    def _check_source(self, root: Path, config: Path) -> None:
        # Compare filesystem identities as well as names (e.g. on case-insensitive volumes).
        if not _local(root) or not _local(config) or root.samefile(self.manager.sessions_dir.parents[1]):
            raise ValueError("Invalid source")
        if self.settings.path.is_file() and config.is_file() and config.samefile(self.settings.path):
            raise ValueError("Cannot import the current profile")

    def preview(self, path: object) -> list[dict[str, Any]]:
        if not isinstance(path, str) or "\0" in path:
            raise ValueError("Invalid profile directory")
        names = _roots()
        roots = [Path(path)] if path else names
        locations = [(root, root / "config.json") for root in roots]
        if not path:
            locations = [*_registered(), *locations]
        target = SqliteSessionStore(self.manager.sessions_dir)
        known = set(map(_import_key, target.inspect_import())) if target.path.is_file() else set[str]()
        allow_models = _empty(self.settings.load())
        choices: dict[str, Choice] = {}
        results: list[dict[str, Any]] = []
        seen: set[Path] = set()
        for root, config in dict.fromkeys(locations):
            if root in seen:
                continue
            try:
                self._check_source(root, config)
                models = _model_revision(_models(config)) if allow_models else None
            except (OSError, RuntimeError, ValueError):
                continue
            for folder, workspace, rows, keys in _workspaces(root, known):
                if not keys and not models:
                    continue
                seen.add(root)
                revision = _revision(rows)
                identity = repr((root, config, folder, workspace)).encode()
                token = hmac.digest(self._secret, identity + revision + (models or b""), "sha256").hex()
                choices[token] = Choice(root, config, folder, keys, revision, models)
                default = workspace == root / "workspace"
                results.append({
                    "id": token, "path": str(root), "workspace": "" if default else str(workspace),
                    "name": names.get(root, root.name) if default else workspace.name,
                    "other": _secondary(root) or _secondary(workspace),
                    "chats": len(keys), "existing": len(rows) - len(keys), "models": models is not None,
                    "latest": max((row["updated_at"] for row in rows), default=""),
                })
        self._choices = choices
        return sorted(results, key=lambda item: (item["chats"] > 0, item["latest"]), reverse=True)

    async def apply(self, payload: dict[str, Any]) -> dict[str, Any]:
        token, parts = payload.get("id"), payload.get("parts")
        if not isinstance(token, str) or token not in self._choices or not isinstance(parts, list) or not parts:
            raise ValueError("Preview required")
        choice = self._choices[token]
        available = {"chats": choice.keys, "models": choice.models}
        if any(not isinstance(part, str) or not available.get(part) for part in cast(list[object], parts)):
            raise ValueError("Invalid selection")
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = SqliteSessionStore(Path(tmp)) if "chats" in parts else None
            models = await asyncio.to_thread(self._stage, choice, snapshot, "models" in parts)
            count = await self.manager.state.import_conversations(
                snapshot, choice.keys, history_projection=session_display_facts,
            ) if snapshot else 0
            if models:
                await asyncio.to_thread(self.settings.update, lambda config: _install_models(config, models))
            return {"chats": count, "models": models is not None}

    def _stage(self, choice: Choice, snapshot: SqliteSessionStore | None, with_models: bool) -> Config | None:
        self._check_source(choice.root, choice.config)
        if snapshot and (
            not choice.folder or not _local(choice.folder) or _revision(_chats(choice.folder, snapshot)) != choice.chats
        ):
            raise ValueError("Preview changed")
        if not with_models:
            return None
        models = _models(choice.config)
        if not models or _model_revision(models) != choice.models or not _empty(self.settings.load()):
            raise ValueError("Preview changed")
        return models
