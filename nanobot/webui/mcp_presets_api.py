from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
import shutil
import urllib.parse
from collections.abc import Awaitable, Callable
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Mapping, cast

from loguru import logger

from nanobot.agent.plugins import (
    AgentPlugin,
    discover_agent_plugins,
    plugin_mcp_server_name,
    plugin_runtime_service_state,
    plugin_webui_view_state,
    set_agent_plugin_enabled,
)
from nanobot.agent.tools.mcp_metadata import MCPIcon, MCPRuntimeSnapshot, mcp_connection_target
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.apps.cli import CliAppManager
from nanobot.apps.protocol import app_manifest, compact_dict
from nanobot.config.errors import ConfigLoadError
from nanobot.config.loader import load_config, resolve_config_env_vars, save_config
from nanobot.config.network import NetworkConfig
from nanobot.config.paths import get_runtime_subdir
from nanobot.config.schema import (
    Config,
    MCPServerConfig,
    PluginRuntimeAuthorizationConfig,
    PluginWebUIAuthorizationConfig,
)
from nanobot.utils.helpers import ensure_dir
from nanobot.webui.mcp_presets import MCP_PRESETS, McpPreset, McpPresetField
from nanobot.webui.mentions import MENTION_NAME, mention_rows
from nanobot.webui.settings_contracts import MutationParams, QueryParams, parameter_value
from nanobot.webui.settings_contracts import query_first as _query_first

if TYPE_CHECKING:
    from nanobot.webui.settings_services import WebUISettingsConfig

_MCP_PRESET_NAME_RE = MENTION_NAME
_SECRET_QUERY_RE = re.compile(
    r"([?&](?:[^=&]*(?:api[_-]?key|token|secret|password|bearer)[^=&]*)=)[^&#\s]+",
    re.IGNORECASE,
)
_SECRET_ASSIGNMENT_RE = re.compile(
    r"((?:api[_-]?key|token|secret|password|bearer)(?:[=:]|\s+))[^,\s'\"&]+",
    re.IGNORECASE,
)
_MCP_ATTACHMENT_KEYS = (
    "display_name",
    "category",
    "transport",
    "logo_url",
    "brand_color",
    "status",
    "configured",
)
_DEFAULT_TEST_TIMEOUT = 20
_DEFAULT_CUSTOM_TIMEOUT = 30
_CUSTOM_ACTIONS = {"custom", "import", "tools"}
_MCP_RUNTIME_STATUSES = {"connecting", "connected", "failed"}

McpReload = Callable[[], Awaitable[dict[str, Any]]]


class McpPresetError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def _favicon_url(domain: str) -> str:
    return f"https://www.google.com/s2/favicons?domain={domain}&sz=64"




def _query_value(query: QueryParams, key: str) -> str | None:
    raw = _query_first(query, key)
    if raw is None:
        return None
    value = raw.strip()
    return value or None


def _preset_by_name(name: str) -> McpPreset:
    if not name or _MCP_PRESET_NAME_RE.match(name) is None:
        raise McpPresetError("invalid MCP preset name")
    for preset in MCP_PRESETS:
        if preset.name == name:
            return preset
    raise McpPresetError("unknown MCP preset", status=404)


def _preset_by_name_optional(name: str) -> McpPreset | None:
    try:
        return _preset_by_name(name)
    except McpPresetError:
        return None


def _known_preset_names() -> set[str]:
    return {preset.name for preset in MCP_PRESETS}


def _known_mcp_names(config_path: Path | None = None) -> set[str]:
    names = _known_preset_names()
    try:
        names.update(load_config(config_path).tools.mcp_servers)
    except ConfigLoadError:
        logger.debug("Could not load configured MCP server names; using built-in presets")
    return names


def normalize_mcp_preset_mentions(
    raw: Any,
    *,
    config_path: Path | None = None,
) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    known = _known_mcp_names(config_path)
    return mention_rows(cast(list[object], raw), _MCP_ATTACHMENT_KEYS, known=known, allow_bools=True)


def _clone_server(server: MCPServerConfig) -> MCPServerConfig:
    return MCPServerConfig.model_validate(server.model_dump(mode="json"))


def _with_managed_stdio_cwd(name: str, cfg: MCPServerConfig) -> MCPServerConfig:
    if cfg.command and (cfg.type in (None, "stdio")) and not cfg.cwd:
        cfg.cwd = str(ensure_dir(get_runtime_subdir("mcp") / name))
    return cfg


def _remove_managed_stdio_cwd(name: str, cfg: MCPServerConfig | None) -> bool:
    if cfg is None or not cfg.cwd:
        return False
    cwd = Path(cfg.cwd).expanduser().resolve(strict=False)
    managed = (get_runtime_subdir("mcp") / name).resolve(strict=False)
    if cwd != managed or not cwd.exists():
        return False
    if cwd.is_symlink() or cwd.is_file():
        cwd.unlink()
    else:
        shutil.rmtree(cwd)
    return True


def _url_with_param(url: str, key: str, value: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    query = [(k, v) for k, v in query if k != key]
    query.append((key, value))
    return urllib.parse.urlunsplit(
        (
            parsed.scheme,
            parsed.netloc,
            parsed.path,
            urllib.parse.urlencode(query),
            parsed.fragment,
        )
    )


def _arg_value(args: list[str], flag: str) -> str | None:
    prefix = f"{flag}="
    for index, item in enumerate(args):
        if item == flag and index + 1 < len(args):
            return args[index + 1]
        if item.startswith(prefix):
            return item[len(prefix):]
    return None


def _with_arg_value(args: list[str], flag: str, value: str) -> list[str]:
    out: list[str] = []
    skip_next = False
    prefix = f"{flag}="
    for item in args:
        if skip_next:
            skip_next = False
            continue
        if item == flag:
            skip_next = True
            continue
        if item.startswith(prefix):
            continue
        out.append(item)
    out.extend([flag, value])
    return out


def _field_value_from_config(field: McpPresetField, cfg: MCPServerConfig | None) -> str | None:
    if cfg is None:
        return None
    target_kind, target_name = field.target
    if target_kind == "env":
        value = cfg.env.get(target_name)
        return value if value else None
    if target_kind == "header":
        value = cfg.headers.get(target_name)
        return value.removeprefix(field.value_prefix) if value else None
    if target_kind == "url":
        return cfg.url or None
    if target_kind == "arg":
        return _arg_value(list(cfg.args), target_name)
    if target_kind == "url_param" and cfg.url:
        parsed = urllib.parse.urlsplit(cfg.url)
        values = urllib.parse.parse_qs(parsed.query).get(target_name)
        if values:
            return values[0]
    return None


def _field_configured(field: McpPresetField, cfg: MCPServerConfig | None) -> bool:
    value = _field_value_from_config(field, cfg)
    if value:
        return True
    return bool(field.env_var and os.environ.get(field.env_var))


def _field_payload(field: McpPresetField, cfg: MCPServerConfig | None) -> dict[str, Any]:
    return {
        "name": field.name,
        "label": field.label,
        "secret": field.secret,
        "required": field.required,
        "configured": _field_configured(field, cfg),
        "placeholder": field.placeholder,
        "env_var": field.env_var,
    }


def _resolve_field_value(
    field: McpPresetField,
    query: QueryParams,
    existing: MCPServerConfig | None,
) -> str | None:
    provided = _query_value(query, field.name)
    if provided:
        return provided
    current = _field_value_from_config(field, existing)
    if current:
        return current
    if field.env_var and os.environ.get(field.env_var):
        return f"${{{field.env_var}}}"
    return None


def _proxy_enabled(query: QueryParams, current: bool = False) -> bool:
    raw = parameter_value(query, "use_proxy")
    if raw is None:
        if isinstance(query, MutationParams) and "use_proxy" in query:
            raise McpPresetError("use_proxy must be true or false")
        return current
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str) and raw.lower() in {"true", "false"}:
        return raw.lower() == "true"
    raise McpPresetError("use_proxy must be true or false")


def _validate_proxy(cfg: MCPServerConfig, network: NetworkConfig) -> None:
    if cfg.use_proxy and (cfg.command or not cfg.url):
        raise McpPresetError("The shared proxy is available for HTTP and SSE MCP connections")
    try:
        network.resolve_proxy(cfg.use_proxy)
    except ValueError as exc:
        raise McpPresetError(str(exc)) from None


def _materialize_server(
    preset: McpPreset,
    query: QueryParams,
    existing: MCPServerConfig | None,
) -> MCPServerConfig:
    if preset.server is None or not preset.install_supported:
        raise McpPresetError(f"{preset.display_name} is not supported yet", status=409)

    cfg = _clone_server(existing or preset.server)
    cfg.use_proxy = _proxy_enabled(query, cfg.use_proxy)
    for field_spec in preset.fields:
        value = _resolve_field_value(field_spec, query, existing)
        if field_spec.required and not value:
            raise McpPresetError(f"missing {field_spec.label}")
        if not value:
            continue
        target_kind, target_name = field_spec.target
        if target_kind == "env":
            cfg.env[target_name] = value
        elif target_kind == "header":
            cfg.headers[target_name] = field_spec.value_prefix + value
        elif target_kind == "arg":
            cfg.args = _with_arg_value(list(cfg.args), target_name, value)
        elif target_kind == "url_param":
            cfg.url = _url_with_param(cfg.url, target_name, value)
        elif target_kind == "url":
            cfg.url = value
    return _with_managed_stdio_cwd(preset.name, cfg)


def _command_available(command: str) -> bool:
    if not command:
        return False
    if shutil.which(command):
        return True
    path = Path(command).expanduser()
    return path.exists() and path.is_file()


def _config_available(cfg: MCPServerConfig | None) -> bool:
    if cfg is None:
        return False
    if cfg.command:
        return _command_available(cfg.command)
    if cfg.url:
        return True
    return False


def _authorization_pending(name: str, cfg: MCPServerConfig) -> bool:
    if cfg.auth != "oauth":
        return False
    from nanobot.agent.tools.mcp_oauth import mcp_oauth_has_credentials

    return not mcp_oauth_has_credentials(name, cfg.url, cfg.oauth_client_metadata_url)


def _status_for(preset: McpPreset, cfg: MCPServerConfig | None) -> str:
    if cfg is None:
        return "not_installed" if preset.install_supported else "coming_soon"
    if any(field.required and not _field_configured(field, cfg) for field in preset.fields):
        return "missing_credentials"
    return _configured_server_status(preset.name, cfg)


def _configured_server_status(name: str, cfg: MCPServerConfig) -> str:
    if _authorization_pending(name, cfg):
        return "authorization_required"
    if cfg.command and not _command_available(cfg.command):
        return "missing_dependency"
    return "configured"


def _connection_summary(cfg: MCPServerConfig | None) -> str:
    if cfg is None:
        return ""
    if cfg.command:
        return " ".join([cfg.command, *cfg.args[:2]]).strip()
    if cfg.url:
        parsed = urllib.parse.urlsplit(cfg.url)
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, "", ""))
    return ""


def _tool_allowlist(cfg: MCPServerConfig | None) -> list[str]:
    if cfg is None:
        return ["*"]
    return list(cfg.enabled_tools)


def _config_plans(install_supported: bool, managed_paths: list[str]) -> dict[str, Any]:
    plan = compact_dict({"strategy": "config", "managed_paths": managed_paths})
    return {
        "install": {
            "supported": install_supported,
            **plan,
            "verification": ["config_present", "dependency_available"],
        },
        "remove": {
            "supported": True,
            **plan,
            "verification": ["config_absent", "managed_paths_absent"] if managed_paths else ["config_absent"],
        },
    }


def _preset_manifest(preset: McpPreset, *, logo_url: str) -> dict[str, Any]:
    server = preset.server
    managed_paths = [f"runtime:mcp/{preset.name}"] if server and server.command else []
    field_specs = [
        compact_dict({
            "name": field.name,
            "target": field.target[0],
            "required": field.required,
            "secret": field.secret,
            "env_var": field.env_var,
        })
        for field in preset.fields
    ]
    capabilities = [
        compact_dict({
            "type": "mcp",
            "transport": preset.transport,
            "auth": server.auth if server and server.auth else None,
            "command": server.command if server and server.command else None,
            "args": list(server.args) if server and server.command else None,
            "url": _connection_summary(server) if server and server.url else None,
            "fields": field_specs,
        })
    ]
    return app_manifest(
        app_id=preset.name,
        display_name=preset.display_name,
        description=preset.description,
        category=preset.category,
        source="mcp-preset",
        docs_url=preset.docs_url,
        logo_url=logo_url,
        brand_color=preset.brand_color,
        capabilities=capabilities,
        **_config_plans(preset.install_supported, managed_paths),
        trust={
            "registry": "mcp-presets",
            "level": "builtin",
            "review_status": "builtin_preset",
        },
    )


def _custom_manifest(name: str, cfg: MCPServerConfig) -> dict[str, Any]:
    transport = cfg.type or ("stdio" if cfg.command else "streamableHttp")
    return app_manifest(
        app_id=name,
        display_name=name,
        description="Custom MCP server from nanobot config.",
        category="custom",
        source="mcp-custom",
        brand_color="#64748B",
        capabilities=[
            compact_dict({
                "type": "mcp",
                "transport": transport,
                "auth": cfg.auth,
                "command": cfg.command or None,
                "url": _connection_summary(cfg) if cfg.url else None,
            })
        ],
        **_config_plans(True, []),
        trust={
            "registry": "user-config",
            "level": "user",
            "review_status": "user_managed",
        },
    )


def _preset_payload(preset: McpPreset, configured_servers: dict[str, MCPServerConfig]) -> dict[str, Any]:
    cfg = configured_servers.get(preset.name)
    status = _status_for(preset, cfg)
    configured = cfg is not None and status not in {"missing_credentials", "authorization_required"}
    logo_url = _favicon_url(preset.brand_domain)
    return {
        "name": preset.name,
        "display_name": preset.display_name,
        "category": preset.category,
        "description": preset.description,
        "docs_url": preset.docs_url,
        "transport": preset.transport,
        "auth": (cfg.auth if cfg is not None else (preset.server.auth if preset.server else None)),
        "use_proxy": cfg.use_proxy if cfg is not None else False,
        "requires": preset.requires,
        "note": preset.note,
        "install_supported": preset.install_supported,
        "installed": cfg is not None,
        "configured": configured,
        "available": configured and _config_available(cfg),
        "status": status,
        "logo_url": logo_url,
        "brand_color": preset.brand_color,
        "required_fields": [_field_payload(field, cfg) for field in preset.fields],
        "connection_summary": _connection_summary(cfg),
        "enabled_tools": _tool_allowlist(cfg),
        "source": "preset",
        "manifest": _preset_manifest(preset, logo_url=logo_url),
    }


def _custom_payload(
    name: str,
    cfg: MCPServerConfig,
    *,
    tool_names: list[str] | None = None,
    tool_descriptions: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    transport = cfg.type
    if not transport:
        transport = "stdio" if cfg.command else ("sse" if cfg.url.rstrip("/").endswith("/sse") else "streamableHttp")
    status = _configured_server_status(name, cfg)
    configured = status != "authorization_required"
    return {
        "name": name,
        "display_name": name,
        "category": "custom",
        "description": "Custom MCP server from nanobot config.",
        "docs_url": "",
        "transport": transport,
        "auth": cfg.auth,
        "use_proxy": cfg.use_proxy,
        "requires": "",
        "note": "",
        "install_supported": True,
        "installed": True,
        "configured": configured,
        "available": configured and _config_available(cfg),
        "status": status,
        "logo_url": None,
        "brand_color": "#64748B",
        "required_fields": [],
        "connection_summary": _connection_summary(cfg),
        "enabled_tools": _tool_allowlist(cfg),
        "tool_names": tool_names or [],
        **({"tool_descriptions": dict(tool_descriptions)} if tool_descriptions else {}),
        "source": "custom",
        "manifest": _custom_manifest(name, cfg),
    }


def _agent_plugin_payload(
    plugin: AgentPlugin,
    configured: Mapping[str, MCPServerConfig],
    *,
    webui_authorizations: Mapping[str, PluginWebUIAuthorizationConfig] | None = None,
    runtime_authorizations: Mapping[str, PluginRuntimeAuthorizationConfig] | None = None,
    active_runtime_names: frozenset[str] | None = None,
) -> dict[str, Any]:
    webui_state = plugin_webui_view_state(plugin, webui_authorizations)
    runtime_service = plugin_runtime_service_state(
        plugin,
        runtime_authorizations,
        active_runtime_names,
    )
    fingerprint = webui_state["fingerprint"] or plugin.fingerprint or ""
    return {
        "name": f"plugin-{plugin.name}",
        "mcp_server_names": [
            host_name for key in plugin.mcp_servers
            if (host_name := plugin_mcp_server_name(plugin.name, key, len(plugin.mcp_servers))) not in configured
        ],
        "display_name": plugin.display_name,
        "category": plugin.category,
        "description": plugin.description or "Agent Plugin",
        "docs_url": plugin.repository,
        "transport": "stdio",
        "requires": ", ".join(plugin.permissions),
        "permissions": list(plugin.permissions),
        "plugin_skills": [
            {"name": skill.name, "description": skill.description}
            for skill in plugin.skills
        ],
        "plugin_servers": list(plugin.mcp_servers),
        **({"plugin_fingerprint": fingerprint} if fingerprint else {}),
        **(
            {
                "webui_views": webui_state["views"],
                "webui_authorized": webui_state["authorized"],
                "webui_fingerprint_changed": webui_state["fingerprint_changed"],
            }
            if webui_state["views"]
            else {}
        ),
        **({"runtime_service": runtime_service} if runtime_service is not None else {}),
        **({"version": plugin.version} if plugin.version else {}),
        "note": "",
        "install_supported": False,
        "installed": True,
        "configured": True,
        "enabled": plugin.enabled,
        "available": plugin.enabled,
        "status": "enabled" if plugin.enabled else "disabled",
        "logo_url": plugin.logo,
        "brand_color": plugin.accent_color,
        "required_fields": [],
        "connection_summary": ", ".join(plugin.mcp_servers),
        "source": "agent-plugin",
    }


def mcp_presets_payload(
    *,
    last_action: dict[str, Any] | None = None,
    tool_preview: Mapping[str, list[str]] | None = None,
    tool_descriptions: Mapping[str, Mapping[str, str]] | None = None,
    runtime_snapshot: MCPRuntimeSnapshot | None = None,
    plugin_runtime_snapshot: Callable[[], frozenset[str]] | None = None,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = load_config(config_path) if config_path is not None else load_config()
    active_runtime_names: frozenset[str] = (
        plugin_runtime_snapshot()
        if plugin_runtime_snapshot is not None
        else frozenset()
    )
    known = _known_preset_names()
    preset_rows = [
        _preset_payload(preset, config.tools.mcp_servers)
        | ({"tool_names": tool_preview.get(preset.name, [])} if tool_preview and preset.name in tool_preview else {})
        | (
            {"tool_descriptions": dict(tool_descriptions[preset.name])}
            if tool_descriptions and tool_descriptions.get(preset.name)
            else {}
        )
        for preset in MCP_PRESETS
    ]
    custom_rows = [
        _custom_payload(
            name,
            cfg,
            tool_names=(tool_preview or {}).get(name),
            tool_descriptions=(tool_descriptions or {}).get(name),
        )
        for name, cfg in sorted(config.tools.mcp_servers.items())
        if name not in known
    ]
    existing_names = {str(row["name"]) for row in (*preset_rows, *custom_rows)}
    managed_plugins = CliAppManager(workspace=config.workspace_path).managed_plugin_owners()
    plugin_rows: list[dict[str, Any]] = [
        _agent_plugin_payload(
            plugin,
            config.tools.mcp_servers,
            webui_authorizations=config.plugins.webui,
            runtime_authorizations=config.plugins.runtime,
            active_runtime_names=active_runtime_names,
        )
        | {"managed_by_cli": managed_plugins.get(plugin.root)}
        for plugin in discover_agent_plugins(config.workspace_path)
    ]
    plugin_server_icons: dict[str, list[MCPIcon]] = {
        name: [] for row in plugin_rows if row["enabled"] for name in row["mcp_server_names"]
    }
    plugin_rows = [row for row in plugin_rows if row["name"] not in existing_names]
    def _plugin_row_ready(row: dict[str, Any]) -> bool:
        has_legacy_components = bool(row.get("plugin_skills") or row.get("plugin_servers"))
        has_modern_components = bool(row.get("webui_views") or row.get("runtime_service"))
        if row.get("enabled") and (has_legacy_components or not has_modern_components):
            return True
        if row.get("webui_authorized"):
            return True
        service = row.get("runtime_service")
        return (
            isinstance(service, dict)
            and cast(dict[str, object], service).get("status") == "running"
        )

    payload: dict[str, Any] = {
        "presets": [*preset_rows, *custom_rows, *plugin_rows],
        "plugin_server_icons": plugin_server_icons,
        "proxy_configured": bool(config.network.proxy),
        "installed_count": len(config.tools.mcp_servers)
        + sum(int(_plugin_row_ready(row)) for row in plugin_rows),
    }
    if last_action is not None:
        payload["last_action"] = last_action
    return attach_mcp_runtime_snapshot(payload, runtime_snapshot, config=config)


def attach_mcp_runtime_snapshot(
    payload: dict[str, Any],
    runtime_snapshot: MCPRuntimeSnapshot | None,
    *,
    config: Config | None = None,
    config_path: Path | None = None,
) -> dict[str, Any]:
    snapshot = runtime_snapshot or MCPRuntimeSnapshot({})
    if snapshot.proxy and config is None:
        config = load_config(config_path)
    icons = snapshot.icons
    projected = dict(payload)
    projected["plugin_server_icons"] = {name: icons.get(name, []) for name in payload["plugin_server_icons"]}
    raw_rows: object = payload.get("presets", [])
    preset_rows = cast(list[object], raw_rows) if isinstance(raw_rows, list) else []
    rows: list[Any] = []
    for raw_row in preset_rows:
        if not isinstance(raw_row, dict):
            rows.append(raw_row)
            continue
        row = dict(cast(dict[str, Any], raw_row))
        name = row["name"]
        status = snapshot.statuses.get(name)
        evidence = snapshot.proxy.get(name)
        cfg = config.tools.mcp_servers.get(name) if config else None
        if evidence and config and cfg and cfg.url and row.get("use_proxy") == cfg.use_proxy:
            proxy_status = evidence.for_target(_desired_target(cfg, config.network))
            if proxy_status is not None:
                row["proxy_apply_status"] = proxy_status
        if row.get("source") == "agent-plugin":
            row["icons"] = [
                icon for server in row["mcp_server_names"] for icon in icons.get(server, [])
            ] if row["enabled"] else []
        else:
            row["icons"] = icons.get(name, []) if row.get("installed") else []
        oauth_authorization_failed = (
            status == "failed"
            and row.get("auth") == "oauth"
            and row.get("status") == "authorization_required"
        )
        if (
            status in _MCP_RUNTIME_STATUSES
            and row.get("installed") is True
            and (row.get("configured") is True or oauth_authorization_failed)
        ):
            row["runtime_status"] = status
        else:
            row.pop("runtime_status", None)
        rows.append(row)
    projected["presets"] = rows
    return projected


def _display_name_for(name: str, preset: McpPreset | None = None) -> str:
    return preset.display_name if preset is not None else name


def _action_message(action: Literal["enable", "remove"], preset: McpPreset) -> dict[str, Any]:
    if action == "enable":
        return {
            "ok": True,
            "message": f"Enabled MCP preset for {preset.display_name}.",
            "installed": True,
            "verification": ["config_present"],
        }
    return {
        "ok": True,
        "message": f"Removed MCP preset for {preset.display_name}.",
        "removed": True,
        "verification": ["config_absent"],
    }


def _server_action_message(
    action: Literal["custom", "tools", "remove", "reconnect", "sign_out"], name: str,
) -> dict[str, Any]:
    verb = {
        "custom": "Saved",
        "tools": "Updated tools for",
        "remove": "Removed",
        "reconnect": "Retried connection for",
        "sign_out": "Signed out of",
    }[action]
    payload: dict[str, Any] = {
        "ok": True,
        "message": f"{verb} MCP server {name}.",
    }
    if action == "custom":
        payload["installed"] = True
        payload["verification"] = ["config_present"]
    elif action == "remove":
        payload["removed"] = True
        payload["verification"] = ["config_absent"]
    return payload


def _restart_required_payload(
    config_path: Path | None, last_action: dict[str, Any] | None = None,
) -> dict[str, Any]:
    payload = mcp_presets_payload(config_path=config_path, last_action=last_action)
    payload["requires_restart"] = True
    return payload


def mcp_reconnect_action(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    name = _validated_server_name((_query_first(query, "name") or "").strip())
    config = load_config(config_path) if config_path is not None else load_config()
    if name not in config.tools.mcp_servers:
        raise McpPresetError("unknown MCP server", status=404)
    return _restart_required_payload(config_path, _server_action_message("reconnect", name))


def _scrub_test_error(text: str) -> str:
    scrubbed = _SECRET_QUERY_RE.sub(r"\1<redacted>", text.strip())
    scrubbed = _SECRET_ASSIGNMENT_RE.sub(r"\1<redacted>", scrubbed)
    return scrubbed[:400] if scrubbed else "Connection failed."


def _checked_at() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _tool_description(tool: Any, tool_name: str, server_name: str) -> str:
    raw = getattr(tool, "description", "")
    if not isinstance(raw, str):
        return ""
    text = " ".join(raw.split()).strip()
    if not text:
        return ""
    wrapped_prefix = f"mcp_{server_name}_"
    short_name = tool_name[len(wrapped_prefix):] if tool_name.startswith(wrapped_prefix) else tool_name
    if text in (tool_name, short_name):
        return ""
    return text[:280]


def _failed_test_action(message: str, error: str) -> dict[str, Any]:
    return {
        "ok": False,
        "message": message,
        "error": error,
        "tool_count": 0,
        "tool_names": [],
        "tool_descriptions": {},
        "checked_at": _checked_at(),
    }


def _test_timeout(cfg: MCPServerConfig) -> int:
    raw = cfg.tool_timeout or _DEFAULT_TEST_TIMEOUT
    return max(5, min(int(raw), _DEFAULT_TEST_TIMEOUT))


async def _close_mcp_stacks(stacks: Mapping[str, Any]) -> None:
    for stack in stacks.values():
        with suppress(Exception):
            await stack.aclose()


async def mcp_presets_test_action(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    from nanobot.agent.tools.mcp import connect_mcp_servers

    name = (_query_first(query, "name") or "").strip()
    if not name:
        raise McpPresetError("missing MCP preset name")
    if _MCP_PRESET_NAME_RE.match(name) is None:
        raise McpPresetError("invalid MCP server name")
    preset = _preset_by_name_optional(name)
    display_name = _display_name_for(name, preset)

    def _load_resolved_config():
        return resolve_config_env_vars(
            load_config(config_path) if config_path is not None else load_config(),
            config_path=config_path,
        )

    try:
        config = await asyncio.to_thread(_load_resolved_config)
    except ValueError as exc:
        error = _scrub_test_error(str(exc))
        return await asyncio.to_thread(
            mcp_presets_payload, last_action=_failed_test_action(error, error), config_path=config_path,
        )

    cfg = config.tools.mcp_servers.get(name)
    if cfg is None:
        raise McpPresetError(f"{display_name} is not enabled", status=404)

    def _preflight_status() -> tuple[str, bool]:
        cmd_ok = True if not cfg.command else _command_available(cfg.command)
        resolved = (
            _status_for(preset, cfg)
            if preset is not None
            else ("missing_dependency" if not cmd_ok else "configured")
        )
        return resolved, cmd_ok

    status, cmd_available = await asyncio.to_thread(_preflight_status)
    last_action: dict[str, Any]
    if status == "missing_credentials":
        last_action = _failed_test_action(f"{display_name} is missing required credentials.", "missing credentials")
        return await asyncio.to_thread(
            mcp_presets_payload, last_action=last_action, config_path=config_path,
        )

    if cfg.command and not cmd_available:
        last_action = _failed_test_action(f"{display_name} requires '{cfg.command}' on PATH.", "missing dependency")
        return await asyncio.to_thread(
            mcp_presets_payload, last_action=last_action, config_path=config_path,
        )

    registry = ToolRegistry()
    stacks: dict[str, Any] = {}
    discovered_descriptions: dict[str, str] = {}
    inspection_cfg = cfg.model_copy(update={"enabled_tools": ["*"]})
    try:
        stacks = await asyncio.wait_for(
            connect_mcp_servers({name: inspection_cfg}, registry, network=config.network),
            timeout=_test_timeout(cfg),
        )
        tool_prefix = f"mcp_{name}_"
        tool_names = sorted(
            tool_name
            for tool_name in registry.tool_names
            if tool_name.startswith(tool_prefix)
        )
        tool_descriptions = {
            tool_name: desc
            for tool_name in tool_names
            if (desc := _tool_description(registry.get(tool_name), tool_name, name))
        }
        if name in stacks:
            discovered_descriptions = tool_descriptions
            last_action = {
                "ok": True,
                "message": (
                    f"{display_name} connected with {len(tool_names)} tools."
                    if tool_names
                    else f"{display_name} connected, but reported no tools."
                ),
                "tool_count": len(tool_names),
                "tool_names": tool_names,
                "tool_descriptions": tool_descriptions,
                "checked_at": _checked_at(),
            }
        else:
            last_action = _failed_test_action(f"{display_name} did not complete an MCP handshake.", "MCP handshake failed")
    except asyncio.TimeoutError:
        last_action = _failed_test_action(f"{display_name} test timed out.", "timeout")
    except Exception as exc:
        last_action = _failed_test_action(f"{display_name} could not connect.", _scrub_test_error(str(exc)))
    finally:
        await _close_mcp_stacks(stacks)

    tool_names = last_action.get("tool_names", [])
    preview = {name: tool_names} if tool_names else None
    descriptions_preview: dict[str, dict[str, str]] | None = (
        {name: discovered_descriptions} if discovered_descriptions else None
    )
    return await asyncio.to_thread(
        mcp_presets_payload,
        last_action=last_action,
        tool_preview=preview,
        tool_descriptions=descriptions_preview,
        config_path=config_path,
    )


def _parse_json_value(raw: Any, *, fallback: Any) -> Any:
    if raw is None:
        return fallback
    if not isinstance(raw, str):
        return raw
    if not raw.strip():
        return fallback
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise McpPresetError(f"invalid JSON: {exc.msg}") from exc


def _parse_string_list(raw: Any) -> list[str]:
    parsed = _parse_json_value(raw, fallback=[])
    if isinstance(parsed, list):
        items = cast(list[object], parsed)
        if all(isinstance(item, str) for item in items):
            return [item for item in cast(list[str], items) if item.strip()]
    if isinstance(parsed, str):
        return shlex.split(parsed)
    raise McpPresetError("expected a JSON string array")


def _parse_string_map(raw: Any) -> dict[str, str]:
    parsed = _parse_json_value(raw, fallback={})
    if not isinstance(parsed, dict):
        raise McpPresetError("expected a JSON object")
    out: dict[str, str] = {}
    for key, value in cast(dict[object, object], parsed).items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise McpPresetError("JSON object values must be strings")
        if key.strip():
            out[key.strip()] = value
    return out


def _parse_enabled_tools(raw: Any) -> list[str]:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return ["*"]
    values = _parse_string_list(raw)
    if "*" in values:
        return ["*"]
    return values


def _normalize_transport(value: str | None, *, command: str = "", url: str = "") -> Literal["stdio", "sse", "streamableHttp"]:
    raw = (value or "").strip()
    if not raw:
        if command:
            return "stdio"
        if url.rstrip("/").endswith("/sse"):
            return "sse"
        return "streamableHttp"
    aliases: dict[str, Literal["stdio", "sse", "streamableHttp"]] = {
        "stdio": "stdio",
        "sse": "sse",
        "streamableHttp": "streamableHttp",
        "streamable-http": "streamableHttp",
        "streamable_http": "streamableHttp",
        "http": "streamableHttp",
    }
    normalized = aliases.get(raw)
    if normalized is None:
        raise McpPresetError("unsupported MCP transport")
    return normalized


def _normalize_auth(
    value: object,
    *,
    transport: Literal["stdio", "sse", "streamableHttp"],
    url: str,
    headers: Mapping[str, str],
) -> Literal["oauth"] | None:
    raw = str(value or "").strip().lower()
    if not raw and url and not headers:
        normalized_url = url.rstrip("/")
        if any(
            preset.server is not None
            and preset.server.auth == "oauth"
            and preset.server.url.rstrip("/") == normalized_url
            for preset in MCP_PRESETS
        ):
            raw = "oauth"
    if not raw:
        return None
    if raw != "oauth":
        raise McpPresetError("unsupported MCP auth type")
    if transport == "stdio":
        raise McpPresetError("MCP OAuth requires a remote HTTP transport")
    return "oauth"


def _validated_server_name(name: str) -> str:
    if not name or _MCP_PRESET_NAME_RE.match(name) is None:
        raise McpPresetError("invalid MCP server name")
    return name.strip().lower()


def _build_mcp_server_config(
    *,
    transport_raw: str | None,
    command: str,
    url: str,
    auth_raw: Any,
    args: list[str],
    env: dict[str, str],
    cwd: str,
    headers: dict[str, str],
    use_proxy: bool,
    tool_timeout: int,
    enabled_tools: list[str],
    oauth_client_metadata_url: str | None = None,
    stdio_error: str,
    remote_error: str,
) -> MCPServerConfig:
    transport = _normalize_transport(transport_raw, command=command, url=url)
    if transport == "stdio" and not command:
        raise McpPresetError(stdio_error)
    if transport in {"sse", "streamableHttp"} and not url:
        raise McpPresetError(remote_error)
    auth = _normalize_auth(auth_raw, transport=transport, url=url, headers=headers)
    try:
        return MCPServerConfig(
            type=transport,
            auth=auth,
            oauth_client_metadata_url=oauth_client_metadata_url if transport in {"sse", "streamableHttp"} else None,
            command=command if transport == "stdio" else "",
            args=args,
            env=env,
            cwd=cwd if transport == "stdio" else "",
            url=url if transport in {"sse", "streamableHttp"} else "",
            headers=headers,
            use_proxy=use_proxy,
            tool_timeout=tool_timeout,
            enabled_tools=enabled_tools,
        )
    except ValueError as exc:
        raise McpPresetError(str(exc)) from exc


def _custom_server_from_query(query: QueryParams) -> tuple[str, MCPServerConfig]:
    name = _validated_server_name((_query_first(query, "name") or "").strip())
    command = (_query_first(query, "command") or "").strip()
    url = (_query_first(query, "url") or "").strip()
    headers = _parse_string_map(parameter_value(query, "headers"))
    raw_timeout = parameter_value(query, "tool_timeout")
    tool_timeout = _DEFAULT_CUSTOM_TIMEOUT
    if raw_timeout is not None and raw_timeout != "":
        if isinstance(raw_timeout, bool):
            raise McpPresetError("tool_timeout must be an integer")
        if isinstance(raw_timeout, int):
            tool_timeout = max(5, min(raw_timeout, 600))
        elif isinstance(raw_timeout, str):
            stripped_timeout = raw_timeout.strip()
            if stripped_timeout:
                try:
                    tool_timeout = max(5, min(int(stripped_timeout), 600))
                except ValueError as exc:
                    raise McpPresetError("tool_timeout must be an integer") from exc
        else:
            raise McpPresetError("tool_timeout must be an integer")
    cfg = _build_mcp_server_config(
        transport_raw=_query_first(query, "transport"),
        command=command,
        url=url,
        auth_raw=_query_first(query, "auth"),
        args=_parse_string_list(parameter_value(query, "args")),
        env=_parse_string_map(parameter_value(query, "env")),
        cwd=(_query_first(query, "cwd") or "").strip(),
        headers=headers,
        use_proxy=_proxy_enabled(query),
        tool_timeout=tool_timeout,
        enabled_tools=_parse_enabled_tools(parameter_value(query, "enabled_tools")),
        stdio_error="stdio MCP servers require a command",
        remote_error="remote MCP servers require a URL",
    )
    return name, cfg


def _mcp_server_config(name: str, raw: Any) -> tuple[str, MCPServerConfig]:
    server_name = _validated_server_name(name)
    if not isinstance(raw, Mapping):
        raise McpPresetError(f"MCP server '{server_name}' must be an object")
    server = cast(Mapping[str, Any], raw)
    command = str(server.get("command") or "").strip()
    url = str(server.get("url") or "").strip()
    transport_value = str(server.get("type", server.get("transport", "")) or "")
    args_value: object = server.get("args") or []
    env_value: object = server.get("env") or {}
    headers_value: object = server.get("headers") or {}
    cwd = str(server.get("cwd") or "").strip()
    enabled_tools_value: object = server.get("enabledTools", server.get("enabled_tools", ["*"]))
    tool_timeout: object = server.get("toolTimeout", server.get("tool_timeout", _DEFAULT_CUSTOM_TIMEOUT))
    try:
        timeout_int = max(5, min(int(cast(Any, tool_timeout)), 600))
    except (TypeError, ValueError):
        timeout_int = _DEFAULT_CUSTOM_TIMEOUT
    if not isinstance(args_value, list):
        raise McpPresetError(f"MCP server '{server_name}' args must be a string array")
    args = cast(list[object], args_value)
    if not all(isinstance(item, str) for item in args):
        raise McpPresetError(f"MCP server '{server_name}' args must be a string array")
    if not isinstance(env_value, dict):
        raise McpPresetError(f"MCP server '{server_name}' env must be a string object")
    env = cast(dict[object, object], env_value)
    if not all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()):
        raise McpPresetError(f"MCP server '{server_name}' env must be a string object")
    if not isinstance(headers_value, dict):
        raise McpPresetError(f"MCP server '{server_name}' headers must be a string object")
    headers = cast(dict[object, object], headers_value)
    if not all(isinstance(k, str) and isinstance(v, str) for k, v in headers.items()):
        raise McpPresetError(f"MCP server '{server_name}' headers must be a string object")
    typed_headers = cast(dict[str, str], headers)
    use_proxy = server.get("useProxy", server.get("use_proxy", False))
    if not isinstance(use_proxy, bool):
        raise McpPresetError(f"MCP server '{server_name}' useProxy must be a boolean")
    metadata_url_raw: object = server.get(
        "oauthClientMetadataUrl",
        server.get("oauth_client_metadata_url"),
    )
    if metadata_url_raw is not None and not isinstance(metadata_url_raw, str):
        raise McpPresetError(f"MCP server '{server_name}' oauthClientMetadataUrl must be a string")
    if not isinstance(enabled_tools_value, list):
        enabled_tools_value = ["*"]
    else:
        enabled_tools = cast(list[object], enabled_tools_value)
        if not all(isinstance(item, str) for item in enabled_tools):
            enabled_tools_value = ["*"]
    cfg = _build_mcp_server_config(
        transport_raw=transport_value,
        command=command,
        url=url,
        auth_raw=server.get("auth"),
        args=cast(list[str], args),
        env=cast(dict[str, str], env),
        cwd=cwd,
        headers=typed_headers,
        use_proxy=use_proxy,
        tool_timeout=timeout_int,
        enabled_tools=cast(list[str], enabled_tools_value),
        oauth_client_metadata_url=metadata_url_raw,
        stdio_error=f"MCP server '{server_name}' stdio transport requires a command",
        remote_error=f"MCP server '{server_name}' remote transport requires a URL",
    )
    return server_name, cfg


def _import_mcp_servers(raw_json: Any) -> dict[str, MCPServerConfig]:
    parsed = _parse_json_value(raw_json, fallback=None)
    if not isinstance(parsed, Mapping):
        raise McpPresetError("MCP config must be a JSON object")
    parsed_mapping = cast(Mapping[str, Any], parsed)
    servers: object = parsed_mapping.get("mcpServers", parsed_mapping)
    if not isinstance(servers, Mapping):
        raise McpPresetError("MCP config must contain mcpServers")
    out: dict[str, MCPServerConfig] = {}
    for name, raw_server in cast(Mapping[object, object], servers).items():
        if not isinstance(name, str):
            raise McpPresetError("MCP server names must be strings")
        server_name, cfg = _mcp_server_config(name, raw_server)
        out[server_name] = cfg
    if not out:
        raise McpPresetError("MCP config contains no servers")
    return out


def _oauth_credentials_replaced(
    previous: MCPServerConfig | None,
    replacement: MCPServerConfig,
) -> bool:
    if previous is None or previous.auth != "oauth":
        return False
    return (
        replacement.auth != "oauth" or replacement.url != previous.url
        or replacement.oauth_client_metadata_url != previous.oauth_client_metadata_url
    )


def custom_mcp_action(
    action: str,
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = load_config(config_path) if config_path is not None else load_config()
    if action == "tools":
        name = _validated_server_name((_query_first(query, "name") or "").strip())
        cfg = config.tools.mcp_servers.get(name)
        if cfg is None:
            raise McpPresetError("unknown MCP server", status=404)
        cfg.enabled_tools = _parse_enabled_tools(parameter_value(query, "enabled_tools"))
        config.tools.mcp_servers[name] = cfg
        save_config(config, config_path)
        return _restart_required_payload(config_path, _server_action_message(action, name))

    if action == "custom":
        name, cfg = _custom_server_from_query(query)
        servers = {name: cfg}
        last_action = _server_action_message(action, name)
    elif action == "import":
        servers = _import_mcp_servers(parameter_value(query, "config"))
        last_action = {"ok": True, "message": f"Imported {len(servers)} MCP server(s)."}
    else:
        raise McpPresetError(f"unknown MCP action '{action}'", status=404)

    for cfg in servers.values():
        _validate_proxy(cfg, config.network)
    delete_credentials = [
        name for name, cfg in servers.items()
        if _oauth_credentials_replaced(config.tools.mcp_servers.get(name), cfg)
    ]
    config.tools.mcp_servers.update(servers)
    save_config(config, config_path)
    if delete_credentials:
        from nanobot.agent.tools.mcp_oauth import delete_mcp_oauth_credentials

        for name in delete_credentials:
            delete_mcp_oauth_credentials(name)
    return _restart_required_payload(config_path, last_action)


def ensure_mcp_oauth_server(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> tuple[str, MCPServerConfig, NetworkConfig]:
    name = _validated_server_name((_query_first(query, "name") or "").strip())
    config = load_config(config_path) if config_path is not None else load_config()
    cfg = config.tools.mcp_servers.get(name)
    preset = _preset_by_name_optional(name)
    fields_provided = preset is not None and any(
        _query_value(query, field.name) for field in preset.fields
    )
    if cfg is None or fields_provided:
        if preset is None:
            raise McpPresetError("unknown MCP preset", status=404)
        if preset.server is None or preset.server.auth != "oauth":
            raise McpPresetError("MCP server does not support browser authorization", status=409)
        cfg = _materialize_server(preset, query, cfg)
    cfg = _clone_server(cfg)
    cfg.use_proxy = _proxy_enabled(query, cfg.use_proxy)
    _validate_proxy(cfg, config.network)
    if cfg.auth != "oauth" or cfg.type not in {"sse", "streamableHttp"} or not cfg.url:
        raise McpPresetError("MCP server is not configured for OAuth", status=409)
    config.tools.mcp_servers[name] = cfg
    save_config(config, config_path)
    return name, cfg, config.network


def _desired_target(cfg: MCPServerConfig, network: NetworkConfig) -> str | None:
    try:
        return mcp_connection_target(resolve_config_env_vars(cfg), network.resolve_proxy(cfg.use_proxy))
    except ValueError:
        return None


def _save_mcp_proxy(name: str, query: QueryParams, config_path: Path | None) -> str:
    config = load_config(config_path)
    existing = config.tools.mcp_servers.get(name)
    if existing is None:
        preset = _preset_by_name(name)
        cfg = _materialize_server(preset, query, None)
    else:
        cfg = _clone_server(existing)
        cfg.use_proxy = _proxy_enabled(query, cfg.use_proxy)
    _validate_proxy(cfg, config.network)
    target = _desired_target(cfg, config.network)
    if target is None:
        raise McpPresetError("Could not resolve MCP connection settings")
    config.tools.mcp_servers[name] = cfg
    save_config(config, config_path)
    return target


def mcp_presets_action(
    action: str,
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    name = (_query_first(query, "name") or "").strip()
    if not name:
        raise McpPresetError("missing MCP preset name")
    if action == "proxy":
        _save_mcp_proxy(name, query, config_path)
        return mcp_presets_payload(config_path=config_path)

    preset = _preset_by_name_optional(name)
    config = load_config(config_path) if config_path is not None else load_config()
    existing = config.tools.mcp_servers.get(name)

    if action == "enable":
        if preset is None:
            raise McpPresetError("unknown MCP preset", status=404)
        cfg = _materialize_server(preset, query, existing)
        _validate_proxy(cfg, config.network)
        config.tools.mcp_servers[preset.name] = cfg
        save_config(config, config_path)
        return _restart_required_payload(config_path, _action_message(action, preset))

    if action == "sign_out":
        if existing is None:
            raise McpPresetError("unknown MCP server", status=404)
        if existing.auth != "oauth":
            raise McpPresetError("MCP server is not configured for OAuth", status=409)
        from nanobot.agent.tools.mcp_oauth import delete_mcp_oauth_credentials

        delete_mcp_oauth_credentials(name)
        return _restart_required_payload(config_path, _server_action_message(action, name))

    if action == "remove":
        if preset is None and name not in config.tools.mcp_servers:
            raise McpPresetError("unknown MCP server", status=404)
        removed_runtime_files = False
        cleanup_error = ""
        if name in config.tools.mcp_servers:
            existing_cfg = config.tools.mcp_servers[name]
            try:
                removed_runtime_files = _remove_managed_stdio_cwd(name, existing_cfg)
            except OSError as exc:
                cleanup_error = str(exc)
            from nanobot.agent.tools.mcp_oauth import delete_mcp_oauth_credentials

            del config.tools.mcp_servers[name]
            save_config(config, config_path)
            delete_mcp_oauth_credentials(name)
        last_action = (
            _action_message(action, preset)
            if preset is not None
            else _server_action_message(action, name)
        )
        if removed_runtime_files:
            last_action["message"] = f"{last_action['message']} Removed managed runtime files."
            last_action["managed_paths_removed"] = [f"runtime:mcp/{name}"]
            last_action["verification"] = ["config_absent", "managed_paths_absent"]
        if cleanup_error:
            last_action["ok"] = False
            last_action["message"] = (
                f"{last_action['message']} Could not remove managed runtime files: {cleanup_error}"
            )
            last_action["verification_failed"] = ["managed_paths_absent"]
        return _restart_required_payload(config_path, last_action)

    if action == "test":
        raise McpPresetError("MCP preset test must run through the async test action", status=500)

    raise McpPresetError(f"unknown MCP preset action '{action}'", status=404)


def attach_mcp_hot_reload_result(
    payload: dict[str, Any],
    result: dict[str, Any],
) -> dict[str, Any]:
    payload = dict(payload)
    payload["hot_reload"] = result
    payload["requires_restart"] = bool(result.get("requires_restart"))
    last_action = dict(payload.get("last_action") or {})
    base_message = str(last_action.get("message") or "").strip()
    reload_message = str(result.get("message") or "").strip()
    if reload_message:
        last_action["message"] = (
            f"{base_message} {reload_message}" if base_message else reload_message
        )
    if "ok" not in last_action:
        last_action["ok"] = bool(result.get("ok", False))
    payload["last_action"] = last_action
    return payload


async def mcp_presets_settings_action(
    action: str | None,
    query: QueryParams,
    *,
    reload_mcp: McpReload | None = None,
    apply_mcp_proxy: Callable[[str, str], None] | None = None,
    mcp_runtime_snapshot: Callable[[], MCPRuntimeSnapshot] | None = None,
    plugin_runtime_snapshot: Callable[[], frozenset[str]] | None = None,
    config: WebUISettingsConfig | None = None,
) -> dict[str, Any]:
    config_path = config.path if config is not None else None
    if action is None:
        return await asyncio.to_thread(
            mcp_presets_payload,
            runtime_snapshot=mcp_runtime_snapshot() if mcp_runtime_snapshot is not None else None,
            plugin_runtime_snapshot=plugin_runtime_snapshot,
            config_path=config_path,
        )
    name = (_query_first(query, "name") or "").strip()
    if name.startswith("plugin-"):
        plugin_config = await asyncio.to_thread(
            load_config if config_path is None else (lambda: load_config(config_path))
        )
        plugin_name = name.removeprefix("plugin-")
        plugins = await asyncio.to_thread(discover_agent_plugins, plugin_config.workspace_path)
        plugin = next((item for item in plugins if item.name == plugin_name), None)
        if name not in plugin_config.tools.mcp_servers and plugin is not None:
            if action not in {"enable", "disable"}:
                raise McpPresetError("Agent Plugins support enable and disable actions only")
            await asyncio.to_thread(
                set_agent_plugin_enabled,
                plugin_config.workspace_path,
                plugin_name,
                action == "enable",
            )
            verb = "enabled" if action == "enable" else "disabled"
            payload = await asyncio.to_thread(
                mcp_presets_payload,
                last_action={"ok": True, "message": f"{plugin.display_name} {verb}."},
                plugin_runtime_snapshot=plugin_runtime_snapshot,
                config_path=config_path,
            )
            if reload_mcp is not None:
                payload = attach_mcp_hot_reload_result(payload, await reload_mcp())
            return await asyncio.to_thread(
                attach_mcp_runtime_snapshot, payload,
                mcp_runtime_snapshot() if mcp_runtime_snapshot is not None else None,
                config_path=config_path,
            )
    if action == "proxy":
        if not name:
            raise McpPresetError("missing MCP preset name")
        if apply_mcp_proxy is None:
            raise McpPresetError("This gateway cannot apply MCP proxy changes", status=503)
        if config is not None:
            target = await asyncio.to_thread(config.run_serialized, lambda path: _save_mcp_proxy(name, query, path))
        else:
            target = await asyncio.to_thread(_save_mcp_proxy, name, query, config_path)
        last_action = None
        try:
            apply_mcp_proxy(name, target)
        except Exception:
            last_action = {"ok": False, "message": "Proxy setting saved but MCP reconnect is unavailable"}
        return await asyncio.to_thread(
            mcp_presets_payload,
            last_action=last_action,
            config_path=config_path,
            runtime_snapshot=mcp_runtime_snapshot() if mcp_runtime_snapshot is not None else None,
            plugin_runtime_snapshot=plugin_runtime_snapshot,
        )
    if action == "test":
        payload = await mcp_presets_test_action(query, config_path=config_path)
        return await asyncio.to_thread(
            attach_mcp_runtime_snapshot, payload,
            mcp_runtime_snapshot() if mcp_runtime_snapshot is not None else None,
            config_path=config_path,
        )
    if action == "reconnect":
        payload = await asyncio.to_thread(
            mcp_reconnect_action,
            query,
            config_path=config_path,
        )
    elif config is not None:
        operation = custom_mcp_action if action in _CUSTOM_ACTIONS else mcp_presets_action
        payload = await asyncio.to_thread(
            config.run_serialized,
            lambda path: operation(action, query, config_path=path),
        )
    elif action in _CUSTOM_ACTIONS:
        payload = await asyncio.to_thread(custom_mcp_action, action, query)
    else:
        payload = await asyncio.to_thread(mcp_presets_action, action, query)
    if reload_mcp is not None:
        payload = attach_mcp_hot_reload_result(payload, await reload_mcp())
    return await asyncio.to_thread(
        attach_mcp_runtime_snapshot, payload,
        mcp_runtime_snapshot() if mcp_runtime_snapshot is not None else None,
        config_path=config_path,
    )
