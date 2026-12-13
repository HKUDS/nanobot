from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, cast

from nanobot.apps.cli import CliAppError, CliAppManager, CliAppsRuntimeConfig
from nanobot.config.loader import load_config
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


def normalize_cli_app_mentions(raw: Any) -> list[dict[str, str]]:
    """Sanitize structured CLI app mentions sent by the WebUI."""
    if not isinstance(raw, list):
        return []
    return mention_rows(cast(list[object], raw), _CLI_APP_ATTACHMENT_KEYS)


def _manager(config_path: Path | None = None) -> CliAppManager:
    config = load_config(config_path)
    return CliAppManager(
        workspace=config.workspace_path,
        runtime=CliAppsRuntimeConfig(run_timeout=config.tools.cli_apps.run_timeout),
    )


async def cli_apps_payload(*, config_path: Path | None = None) -> dict[str, Any]:
    # Configuration, receipts and executable discovery can all block on disk.
    return await asyncio.to_thread(lambda: _manager(config_path).payload())


def cli_apps_action(
    action: str,
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    name = (_query_first(query, "name") or "").strip()
    if not name:
        raise CliAppError("missing CLI app name")
    if action == "detach":
        return _manager(config_path).detach(name)
    if action == "test":
        return _manager(config_path).test(name)
    raise CliAppError(f"unknown CLI app action '{action}'", status=404)
