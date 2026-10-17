from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from nanobot.agent.plugins import AgentPlugins
from nanobot.apps.cli import CliAppError, CliAppManager, CliAppsRuntimeConfig
from nanobot.config.loader import get_config_path, load_config
from nanobot.webui.mentions import mention_rows
from nanobot.webui.settings_contracts import QueryParams
from nanobot.webui.settings_contracts import query_first as _query_first

_CLI_APP_ATTACHMENT_KEYS = (
    "display_name",
    "category",
    "entry_point",
    "logo_url",
    "brand_color",
)
_CATALOG_REFRESH_RETRY_SECONDS = 60.0
_catalog_refresh_task: asyncio.Task[None] | None = None
_catalog_refresh_last_started = 0.0


async def _refresh_catalog(manager: CliAppManager) -> None:
    try:
        await manager.refresh_catalog_cache(force_refresh=True)
    except Exception:
        pass


def _start_catalog_refresh(manager: CliAppManager) -> bool:
    global _catalog_refresh_last_started, _catalog_refresh_task
    now = time.monotonic()
    if _catalog_refresh_task is not None and not _catalog_refresh_task.done():
        return True
    if now - _catalog_refresh_last_started < _CATALOG_REFRESH_RETRY_SECONDS:
        return False
    _catalog_refresh_last_started = now
    _catalog_refresh_task = asyncio.create_task(_refresh_catalog(manager))
    return True


def normalize_cli_app_mentions(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    return mention_rows(cast(list[object], raw), _CLI_APP_ATTACHMENT_KEYS)


def _manager(config_path: Path | None = None) -> CliAppManager:
    config = load_config(config_path) if config_path is not None else load_config()
    cli_cfg = config.tools.cli_apps
    return CliAppManager(
        workspace=config.workspace_path,
        plugins=AgentPlugins(
            home=config.runtime_data_dir or get_config_path().expanduser().resolve().parent,
            workspace=config.workspace_path,
        ),
        runtime=CliAppsRuntimeConfig(
            install_timeout=cli_cfg.install_timeout,
            run_timeout=cli_cfg.run_timeout,
            catalog_ttl_seconds=cli_cfg.catalog_ttl_seconds,
        ),
    )


@dataclass(frozen=True, slots=True)
class _LocalRead:
    payload: dict[str, Any]
    refresh_manager: CliAppManager | None = None


def _read_local(*, installed_only: bool, config_path: Path | None) -> _LocalRead:
    manager = _manager(config_path) if config_path is not None else _manager()
    if installed_only:
        return _LocalRead(manager.installed_payload())
    payload = manager.payload(cache_only=True)
    refresh_manager = None if manager.catalog_cache_fresh(include_optional=True) else manager
    if not payload["apps"]:
        installed = manager.installed_payload()
        if installed["apps"]:
            payload = installed
    return _LocalRead(payload, refresh_manager)


async def cli_apps_payload(
    *,
    installed_only: bool = False,
    config_path: Path | None = None,
) -> dict[str, Any]:
    local = await asyncio.to_thread(_read_local, installed_only=installed_only, config_path=config_path)
    if not installed_only:
        local.payload["catalog_refresh_pending"] = (
            _start_catalog_refresh(local.refresh_manager) if local.refresh_manager is not None else False
        )
    return local.payload


def cli_apps_action(
    action: str,
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    name = (_query_first(query, "name") or "").strip()
    if not name:
        raise CliAppError("missing CLI app name")
    manager = _manager(config_path) if config_path is not None else _manager()
    if action == "install":
        return manager.install(name)
    if action == "update":
        return manager.update(name)
    if action == "uninstall":
        return manager.uninstall(name)
    if action == "test":
        return manager.test(name)
    raise CliAppError(f"unknown CLI app action '{action}'", status=404)
