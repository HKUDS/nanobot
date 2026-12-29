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
    discover_agent_plugins,
    plugin_mcp_server_name,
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
from nanobot.config.schema import Config, MCPServerConfig
from nanobot.utils.helpers import ensure_dir
from nanobot.webui.mcp_presets import MCP_PRESETS, McpPreset, McpPresetField
from nanobot.webui.mentions import MENTION_NAME, mention_rows
from nanobot.webui.settings_contracts import MutationParams, QueryParams, parameter_value
from nanobot.webui.settings_contracts import query_first as _query_first

if TYPE_CHECKING:
    from nanobot.webui.settings_services import WebUISettingsConfig

_MCP_PRESET_NAME_RE = MENTION_NAME
_SECRET_QUERY_RE = re.compile(
    r"([?&](?:[^=&]*(?:api[_-]?key|token|secret|password|bearer)[^=&]*)=)[^&#\s]+", re.IGNORECASE)
_SECRET_ASSIGNMENT_RE = re.compile(r"((?:api[_-]?key|token|secret|password|bearer)(?:[=:]|\s+))[^,\s'\"&]+",
    re.IGNORECASE)
_MCP_ATTACHMENT_KEYS = ("display_name", "category", "transport", "logo_url", "brand_color", "status", "configured")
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

def _load_cfg(config_path: Path | None) -> Config:
    return load_config(config_path) if config_path is not None else load_config()

def _query_value(query: QueryParams, key: str) -> str | None:
    return (raw.strip() or None) if (raw := _query_first(query, key)) is not None else None

def _preset_by_name(name: str) -> McpPreset:
    if not name or _MCP_PRESET_NAME_RE.match(name) is None:
        raise McpPresetError("invalid MCP preset name")
    if (preset := next((p for p in MCP_PRESETS if p.name == name), None)) is None:
        raise McpPresetError("unknown MCP preset", status=404)
    return preset

def _preset_by_name_optional(name: str) -> McpPreset | None:
    return next((p for p in MCP_PRESETS if p.name == name), None) if name and _MCP_PRESET_NAME_RE.match(name) else None

def _known_preset_names() -> set[str]: return {preset.name for preset in MCP_PRESETS}

def normalize_mcp_preset_mentions(raw: Any, *, config_path: Path | None = None) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    known = _known_preset_names()
    try:
        known.update(load_config(config_path).tools.mcp_servers)
    except ConfigLoadError:
        logger.debug("Could not load configured MCP server names; using built-in presets")
    return mention_rows(cast(list[object], raw), _MCP_ATTACHMENT_KEYS, known=known, allow_bools=True)

def _clone_server(server: MCPServerConfig) -> MCPServerConfig:
    return MCPServerConfig.model_validate(server.model_dump(mode="json"))

def _field_value_from_config(field: McpPresetField, cfg: MCPServerConfig | None) -> str | None:
    if cfg is None:
        return None
    target_kind, target_name = field.target
    if target_kind == "env":
        return cfg.env.get(target_name) or None
    if target_kind == "header":
        return value.removeprefix(field.value_prefix) if (value := cfg.headers.get(target_name)) else None
    if target_kind == "url":
        return cfg.url or None
    if target_kind == "arg":
        prefix = f"{target_name}="
        for i, item in enumerate(cfg.args):
            if item == target_name and i + 1 < len(cfg.args):
                return cfg.args[i + 1]
            if item.startswith(prefix):
                return item[len(prefix):]
    elif target_kind == "url_param" and cfg.url:
        if values := urllib.parse.parse_qs(urllib.parse.urlsplit(cfg.url).query).get(target_name):
            return values[0]
    return None

def _field_configured(field: McpPresetField, cfg: MCPServerConfig | None) -> bool:
    return bool(_field_value_from_config(field, cfg) or (field.env_var and os.environ.get(field.env_var)))

def _proxy_enabled(query: QueryParams, current: bool = False) -> bool:
    if (raw := parameter_value(query, "use_proxy")) is None:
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

def _materialize_server(preset: McpPreset, query: QueryParams, existing: MCPServerConfig | None) -> MCPServerConfig:
    if preset.server is None or not preset.install_supported:
        raise McpPresetError(f"{preset.display_name} is not supported yet", status=409)
    cfg = _clone_server(existing or preset.server)
    cfg.use_proxy = _proxy_enabled(query, cfg.use_proxy)
    for field_spec in preset.fields:
        value = (_query_value(query, field_spec.name) or _field_value_from_config(field_spec, existing)
            or (f"${{{field_spec.env_var}}}" if field_spec.env_var and os.environ.get(field_spec.env_var) else None))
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
            out: list[str] = []
            skip, prefix = False, f"{target_name}="
            for item in cfg.args:
                if skip:
                    skip = False
                elif item == target_name:
                    skip = True
                elif not item.startswith(prefix):
                    out.append(item)
            cfg.args = [*out, target_name, value]
        elif target_kind == "url_param":
            parsed = urllib.parse.urlsplit(cfg.url)
            q = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True) if k != target_name]
            cfg.url = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path,
                urllib.parse.urlencode([*q, (target_name, value)]), parsed.fragment))
        elif target_kind == "url":
            cfg.url = value
    if cfg.command and cfg.type in (None, "stdio") and not cfg.cwd:
        cfg.cwd = str(ensure_dir(get_runtime_subdir("mcp") / preset.name))
    return cfg

def _command_available(command: str) -> bool:
    return bool(command) and (bool(shutil.which(command)) or ((p := Path(command).expanduser()).exists() and p.is_file()))

def _config_available(cfg: MCPServerConfig | None) -> bool:
    return False if cfg is None else (_command_available(cfg.command) if cfg.command else bool(cfg.url))

def _authorization_pending(name: str, cfg: MCPServerConfig) -> bool:
    if cfg.auth != "oauth":
        return False
    from nanobot.agent.tools.mcp_oauth import mcp_oauth_has_credentials
    return not mcp_oauth_has_credentials(name, cfg.url, cfg.oauth_client_metadata_url)

def _status_for(preset: McpPreset, cfg: MCPServerConfig | None) -> str:
    if cfg is None:
        return "not_installed" if preset.install_supported else "coming_soon"
    if any(f.required and not _field_configured(f, cfg) for f in preset.fields):
        return "missing_credentials"
    return _configured_server_status(preset.name, cfg)

def _configured_server_status(name: str, cfg: MCPServerConfig) -> str:
    return ("authorization_required" if _authorization_pending(name, cfg)
        else "missing_dependency" if cfg.command and not _command_available(cfg.command) else "configured")

def _connection_summary(cfg: MCPServerConfig | None) -> str:
    if cfg is None:
        return ""
    if cfg.command:
        return " ".join([cfg.command, *cfg.args[:2]]).strip()
    if cfg.url:
        p = urllib.parse.urlsplit(cfg.url)
        return urllib.parse.urlunsplit((p.scheme, p.netloc, p.path, "", ""))
    return ""

def _config_plans(install_supported: bool, managed_paths: list[str]) -> dict[str, Any]:
    plan = compact_dict({"strategy": "config", "managed_paths": managed_paths})
    return {"install": {"supported": install_supported, **plan,
        "verification": ["config_present", "dependency_available"]}, "remove": {"supported": True, **plan,
        "verification": ["config_absent", "managed_paths_absent"] if managed_paths else ["config_absent"]}}

def mcp_presets_payload(*, last_action: dict[str, Any] | None = None, tool_preview: Mapping[str,
    list[str]] | None = None, tool_descriptions: Mapping[str, Mapping[str, str]] | None = None,
    runtime_snapshot: MCPRuntimeSnapshot | None = None, config_path: Path | None = None) -> dict[str, Any]:
    config = _load_cfg(config_path)
    servers = config.tools.mcp_servers
    known = _known_preset_names()
    preset_rows: list[dict[str, Any]] = []
    for preset in MCP_PRESETS:
        cfg = servers.get(preset.name)
        status = _status_for(preset, cfg)
        configured = cfg is not None and status not in {"missing_credentials", "authorization_required"}
        logo_url = f"https://www.google.com/s2/favicons?domain={preset.brand_domain}&sz=64"
        srv = preset.server
        managed_paths = [f"runtime:mcp/{preset.name}"] if srv and srv.command else []
        manifest = app_manifest(app_id=preset.name, display_name=preset.display_name, description=preset.description,
            category=preset.category, source="mcp-preset", docs_url=preset.docs_url, logo_url=logo_url,
            brand_color=preset.brand_color, capabilities=[compact_dict({"type": "mcp", "transport": preset.transport,
            "auth": srv.auth if srv and srv.auth else None, "command": srv.command if srv and srv.command else None,
            "args": list(srv.args) if srv and srv.command else None,
            "url": _connection_summary(srv) if srv and srv.url else None, "fields": [compact_dict({"name": f.name,
            "target": f.target[0], "required": f.required, "secret": f.secret,
            "env_var": f.env_var}) for f in preset.fields]})], **_config_plans(preset.install_supported,
            managed_paths), trust={"registry": "mcp-presets", "level": "builtin", "review_status": "builtin_preset"})
        row: dict[str, Any] = {"name": preset.name, "display_name": preset.display_name, "category": preset.category,
            "description": preset.description, "docs_url": preset.docs_url, "transport": preset.transport,
            "auth": cfg.auth if cfg is not None else (srv.auth if srv else None),
            "use_proxy": cfg.use_proxy if cfg is not None else False, "requires": preset.requires,
            "note": preset.note, "install_supported": preset.install_supported, "installed": cfg is not None,
            "configured": configured, "available": configured and _config_available(cfg), "status": status,
            "logo_url": logo_url, "brand_color": preset.brand_color, "required_fields": [{"name": f.name,
            "label": f.label, "secret": f.secret, "required": f.required, "configured": _field_configured(f, cfg),
            "placeholder": f.placeholder, "env_var": f.env_var} for f in preset.fields],
            "connection_summary": _connection_summary(cfg),
            "enabled_tools": ["*"] if cfg is None else list(cfg.enabled_tools), "source": "preset",
            "manifest": manifest}
        if tool_preview and preset.name in tool_preview:
            row["tool_names"] = tool_preview.get(preset.name, [])
        if tool_descriptions and tool_descriptions.get(preset.name):
            row["tool_descriptions"] = dict(tool_descriptions[preset.name])
        preset_rows.append(row)
    custom_rows: list[dict[str, Any]] = []
    for name, cfg in sorted(servers.items()):
        if name in known:
            continue
        transport = cfg.type or ("stdio" if cfg.command else (
            "sse" if cfg.url.rstrip("/").endswith("/sse") else "streamableHttp"))
        status = _configured_server_status(name, cfg)
        configured = status != "authorization_required"
        td = (tool_descriptions or {}).get(name)
        manifest = app_manifest(app_id=name, display_name=name, description="Custom MCP server from nanobot config.",
            category="custom", source="mcp-custom", brand_color="#64748B", capabilities=[compact_dict({"type": "mcp",
            "transport": cfg.type or ("stdio" if cfg.command else "streamableHttp"), "auth": cfg.auth,
            "command": cfg.command or None, "url": _connection_summary(cfg) if cfg.url else None})],
            **_config_plans(True, []), trust={"registry": "user-config", "level": "user",
            "review_status": "user_managed"})
        custom_rows.append({"name": name, "display_name": name, "category": "custom",
            "description": "Custom MCP server from nanobot config.", "docs_url": "", "transport": transport,
            "auth": cfg.auth, "use_proxy": cfg.use_proxy, "requires": "", "note": "", "install_supported": True,
            "installed": True, "configured": configured, "available": configured and _config_available(cfg),
            "status": status, "logo_url": None, "brand_color": "#64748B", "required_fields": [],
            "connection_summary": _connection_summary(cfg), "enabled_tools": list(cfg.enabled_tools),
            "tool_names": (tool_preview or {}).get(name) or [],
            **({"tool_descriptions": dict(td)} if td else {}), "source": "custom", "manifest": manifest})
    existing_names = {str(row["name"]) for row in (*preset_rows, *custom_rows)}
    managed_plugins = CliAppManager(workspace=config.workspace_path).managed_plugin_owners()
    plugin_rows: list[dict[str, Any]] = [{"name": f"plugin-{p.name}",
        "mcp_server_names": [h for k in p.mcp_servers if (h := plugin_mcp_server_name(p.name, k,
        len(p.mcp_servers))) not in servers], "display_name": p.display_name, "category": p.category,
        "description": p.description or "Agent Plugin", "docs_url": p.repository, "transport": "stdio",
        "requires": ", ".join(p.permissions), "permissions": list(p.permissions), "plugin_skills": [{"name": s.name,
        "description": s.description} for s in p.skills], "plugin_servers": list(p.mcp_servers),
        **({"version": p.version} if p.version else {}), "note": "", "install_supported": False, "installed": True,
        "configured": True, "enabled": p.enabled, "available": p.enabled,
        "status": "enabled" if p.enabled else "disabled", "logo_url": p.logo, "brand_color": p.accent_color,
        "required_fields": [], "connection_summary": ", ".join(p.mcp_servers), "source": "agent-plugin",
        "managed_by_cli": managed_plugins.get(p.root)} for p in discover_agent_plugins(config.workspace_path)]
    plugin_server_icons: dict[str, list[MCPIcon]] = {
        name: [] for row in plugin_rows if row["enabled"] for name in row["mcp_server_names"]}
    plugin_rows = [row for row in plugin_rows if row["name"] not in existing_names]
    payload: dict[str, Any] = {"presets": [*preset_rows, *custom_rows, *plugin_rows],
        "plugin_server_icons": plugin_server_icons, "proxy_configured": bool(config.network.proxy),
        "installed_count": len(servers) + sum(int(row["enabled"]) for row in plugin_rows)}
    if last_action is not None:
        payload["last_action"] = last_action
    return attach_mcp_runtime_snapshot(payload, runtime_snapshot, config=config)

def attach_mcp_runtime_snapshot(payload: dict[str, Any], runtime_snapshot: MCPRuntimeSnapshot | None, *,
    config: Config | None = None, config_path: Path | None = None) -> dict[str, Any]:
    snapshot = runtime_snapshot or MCPRuntimeSnapshot({})
    if snapshot.proxy and config is None:
        config = load_config(config_path)
    icons = snapshot.icons
    projected = dict(payload)
    projected["plugin_server_icons"] = {name: icons.get(name, []) for name in payload["plugin_server_icons"]}
    installed_servers: set[str] = set(payload["plugin_server_icons"])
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
            if (proxy_status := evidence.for_target(_desired_target(cfg, config.network))) is not None:
                row["proxy_apply_status"] = proxy_status
        if row.get("source") == "agent-plugin":
            row["icons"] = [icon for server in row["mcp_server_names"] for icon in icons.get(server, [])
                ] if row["enabled"] else []
        elif row.get("installed"):
            installed_servers.add(name)
            row["icons"] = icons.get(name, [])
        else:
            row["icons"] = []
        oauth_authorization_failed = (status == "failed" and row.get("auth") == "oauth"
            and row.get("status") == "authorization_required")
        if (status in _MCP_RUNTIME_STATUSES and row.get("installed") is True
            and (row.get("configured") is True or oauth_authorization_failed)):
            row["runtime_status"] = status
        else:
            row.pop("runtime_status", None)
        rows.append(row)
    projected["presets"] = rows
    projected["tool_icons"] = {
        name: tools for name, tools in snapshot.tool_icons.items() if name in installed_servers}
    return projected

def _action_message(action: Literal["enable", "remove"], preset: McpPreset) -> dict[str, Any]:
    return ({"ok": True, "message": f"Enabled MCP preset for {preset.display_name}.", "installed": True,
        "verification": ["config_present"]} if action == "enable" else {"ok": True,
        "message": f"Removed MCP preset for {preset.display_name}.", "removed": True,
        "verification": ["config_absent"]})

def _server_action_message(action: Literal["custom", "tools", "remove", "reconnect", "sign_out"], name: str,
    ) -> dict[str, Any]:
    verb = {"custom": "Saved", "tools": "Updated tools for", "remove": "Removed",
        "reconnect": "Retried connection for", "sign_out": "Signed out of"}[action]
    extra = ({"installed": True, "verification": ["config_present"]} if action == "custom"
        else {"removed": True, "verification": ["config_absent"]} if action == "remove" else {})
    return {"ok": True, "message": f"{verb} MCP server {name}.", **extra}

def _restart_required_payload(config_path: Path | None, last_action: dict[str, Any] | None = None) -> dict[str, Any]:
    return {**mcp_presets_payload(config_path=config_path, last_action=last_action), "requires_restart": True}

def mcp_reconnect_action(query: QueryParams, *, config_path: Path | None = None) -> dict[str, Any]:
    name = _validated_server_name((_query_first(query, "name") or "").strip())
    if name not in _load_cfg(config_path).tools.mcp_servers:
        raise McpPresetError("unknown MCP server", status=404)
    return _restart_required_payload(config_path, _server_action_message("reconnect", name))

def _scrub_test_error(text: str) -> str:
    scrubbed = _SECRET_ASSIGNMENT_RE.sub(r"\1<redacted>", _SECRET_QUERY_RE.sub(r"\1<redacted>", text.strip()))
    return scrubbed[:400] if scrubbed else "Connection failed."

def _checked_at() -> str: return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

def _failed_test_action(message: str, error: str) -> dict[str, Any]:
    return {"ok": False, "message": message, "error": error, "tool_count": 0, "tool_names": [],
        "tool_descriptions": {}, "checked_at": _checked_at()}

async def mcp_presets_test_action(query: QueryParams, *, config_path: Path | None = None) -> dict[str, Any]:
    from nanobot.agent.tools.mcp import connect_mcp_servers
    if not (name := (_query_first(query, "name") or "").strip()):
        raise McpPresetError("missing MCP preset name")
    if _MCP_PRESET_NAME_RE.match(name) is None:
        raise McpPresetError("invalid MCP server name")
    preset = _preset_by_name_optional(name)
    display_name = preset.display_name if preset is not None else name
    try:
        config = await asyncio.to_thread(lambda: resolve_config_env_vars(_load_cfg(config_path), config_path=config_path))
    except ValueError as exc:
        error = _scrub_test_error(str(exc))
        return await asyncio.to_thread(
            mcp_presets_payload, last_action=_failed_test_action(error, error), config_path=config_path)
    if (cfg := config.tools.mcp_servers.get(name)) is None:
        raise McpPresetError(f"{display_name} is not enabled", status=404)
    def _preflight() -> tuple[str, bool]:
        cmd_ok = not cfg.command or _command_available(cfg.command)
        return (_status_for(preset, cfg) if preset is not None else ("configured" if cmd_ok else "missing_dependency"), cmd_ok)
    status, cmd_available = await asyncio.to_thread(_preflight)
    if status == "missing_credentials":
        return await asyncio.to_thread(mcp_presets_payload,
            last_action=_failed_test_action(f"{display_name} is missing required credentials.", "missing credentials"),
            config_path=config_path)
    if cfg.command and not cmd_available:
        return await asyncio.to_thread(mcp_presets_payload,
            last_action=_failed_test_action(f"{display_name} requires '{cfg.command}' on PATH.", "missing dependency"),
            config_path=config_path)
    registry, stacks, discovered_descriptions = ToolRegistry(), cast(dict[str, Any], {}), cast(dict[str, str], {})
    try:
        stacks = await asyncio.wait_for(
            connect_mcp_servers({name: cfg.model_copy(update={"enabled_tools": ["*"]})}, registry, network=config.network),
            timeout=max(5, min(int(cfg.tool_timeout or _DEFAULT_TEST_TIMEOUT), _DEFAULT_TEST_TIMEOUT)))
        tool_prefix = f"mcp_{name}_"
        tool_names = sorted(t for t in registry.tool_names if t.startswith(tool_prefix))
        tool_descriptions: dict[str, str] = {}
        for tn in tool_names:
            if isinstance(raw_desc := getattr(registry.get(tn), "description", ""), str):
                if (txt := " ".join(raw_desc.split()).strip()) and txt not in (tn, tn.removeprefix(tool_prefix)):
                    tool_descriptions[tn] = txt[:280]
        if name in stacks:
            discovered_descriptions = tool_descriptions
            last_action: dict[str, Any] = {"ok": True,
                "message": f"{display_name} connected with {len(tool_names)} tools." if tool_names else f"{display_name} connected, but reported no tools.",
                "tool_count": len(tool_names), "tool_names": tool_names, "tool_descriptions": tool_descriptions,
                "checked_at": _checked_at()}
        else:
            last_action = _failed_test_action(f"{display_name} did not complete an MCP handshake.", "MCP handshake failed")
    except asyncio.TimeoutError:
        last_action = _failed_test_action(f"{display_name} test timed out.", "timeout")
    except Exception as exc:
        last_action = _failed_test_action(f"{display_name} could not connect.", _scrub_test_error(str(exc)))
    finally:
        for stack in stacks.values():
            with suppress(Exception):
                await stack.aclose()
    return await asyncio.to_thread(mcp_presets_payload, last_action=last_action,
        tool_preview={name: tool_names} if (tool_names := last_action.get("tool_names", [])) else None,
        tool_descriptions={name: discovered_descriptions} if discovered_descriptions else None,
        config_path=config_path)

def _parse_json_value(raw: Any, *, fallback: Any) -> Any:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return fallback
    if not isinstance(raw, str):
        return raw
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise McpPresetError(f"invalid JSON: {exc.msg}") from exc

def _parse_string_list(raw: Any) -> list[str]:
    if isinstance((parsed := _parse_json_value(raw, fallback=[])), list):
        items = cast(list[object], parsed)
        if all(isinstance(item, str) for item in items):
            return [item for item in cast(list[str], items) if item.strip()]
    if isinstance(parsed, str):
        return shlex.split(parsed)
    raise McpPresetError("expected a JSON string array")

def _parse_string_map(raw: Any) -> dict[str, str]:
    if not isinstance((parsed := _parse_json_value(raw, fallback={})), dict):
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
    return ["*"] if "*" in values else values

def _validated_server_name(name: str) -> str:
    if not name or _MCP_PRESET_NAME_RE.match(name) is None:
        raise McpPresetError("invalid MCP server name")
    return name.strip().lower()
_TRANSPORT_ALIASES: dict[str, Literal["stdio", "sse", "streamableHttp"]] = {
    "stdio": "stdio", "sse": "sse", "streamableHttp": "streamableHttp",
    "streamable-http": "streamableHttp", "streamable_http": "streamableHttp", "http": "streamableHttp"}

def _build_mcp_server_config(*, transport_raw: str | None, command: str, url: str, auth_raw: Any,
    args: list[str], env: dict[str, str], cwd: str, headers: dict[str, str], use_proxy: bool,
    tool_timeout: int, enabled_tools: list[str], oauth_client_metadata_url: str | None = None,
    stdio_error: str, remote_error: str) -> MCPServerConfig:
    if not (raw_t := (transport_raw or "").strip()):
        transport: Literal["stdio", "sse", "streamableHttp"] = (
            "stdio" if command else "sse" if url.rstrip("/").endswith("/sse") else "streamableHttp")
    elif (normalized_t := _TRANSPORT_ALIASES.get(raw_t)) is None:
        raise McpPresetError("unsupported MCP transport")
    else:
        transport = normalized_t
    if transport == "stdio" and not command:
        raise McpPresetError(stdio_error)
    if transport in {"sse", "streamableHttp"} and not url:
        raise McpPresetError(remote_error)
    raw_auth = str(auth_raw or "").strip().lower()
    if not raw_auth and url and not headers and any(
            p.server is not None and p.server.auth == "oauth" and p.server.url.rstrip("/") == url.rstrip("/")
            for p in MCP_PRESETS):
        raw_auth = "oauth"
    if raw_auth and raw_auth != "oauth":
        raise McpPresetError("unsupported MCP auth type")
    if raw_auth == "oauth" and transport == "stdio":
        raise McpPresetError("MCP OAuth requires a remote HTTP transport")
    is_remote = transport in {"sse", "streamableHttp"}
    try:
        return MCPServerConfig(type=transport, auth="oauth" if raw_auth else None,
            oauth_client_metadata_url=oauth_client_metadata_url if is_remote else None,
            command=command if transport == "stdio" else "", args=args, env=env,
            cwd=cwd if transport == "stdio" else "", url=url if is_remote else "",
            headers=headers, use_proxy=use_proxy, tool_timeout=tool_timeout, enabled_tools=enabled_tools)
    except ValueError as exc:
        raise McpPresetError(str(exc)) from exc

def _require_str_dict(raw: object, server_name: str, field: str) -> dict[str, str]:
    if not isinstance(raw, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in cast(dict[object, object], raw).items()):
        raise McpPresetError(f"MCP server '{server_name}' {field} must be a string object")
    return cast(dict[str, str], raw)

def custom_mcp_action(action: str, query: QueryParams, *, config_path: Path | None = None) -> dict[str, Any]:
    config = _load_cfg(config_path)
    if action == "tools":
        name = _validated_server_name((_query_first(query, "name") or "").strip())
        if (cfg := config.tools.mcp_servers.get(name)) is None:
            raise McpPresetError("unknown MCP server", status=404)
        cfg.enabled_tools = _parse_enabled_tools(parameter_value(query, "enabled_tools"))
        config.tools.mcp_servers[name] = cfg
        save_config(config, config_path)
        return _restart_required_payload(config_path, _server_action_message(action, name))
    if action == "custom":
        name = _validated_server_name((_query_first(query, "name") or "").strip())
        raw_timeout = parameter_value(query, "tool_timeout")
        tool_timeout = _DEFAULT_CUSTOM_TIMEOUT
        if raw_timeout is not None and raw_timeout != "":
            if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, str)):
                raise McpPresetError("tool_timeout must be an integer")
            if isinstance(raw_timeout, int):
                tool_timeout = max(5, min(raw_timeout, 600))
            elif stripped_t := raw_timeout.strip():
                try:
                    tool_timeout = max(5, min(int(stripped_t), 600))
                except ValueError as exc:
                    raise McpPresetError("tool_timeout must be an integer") from exc
        servers = {name: _build_mcp_server_config(transport_raw=_query_first(query, "transport"),
            command=(_query_first(query, "command") or "").strip(), url=(_query_first(query, "url") or "").strip(),
            auth_raw=_query_first(query, "auth"), args=_parse_string_list(parameter_value(query, "args")),
            env=_parse_string_map(parameter_value(query, "env")), cwd=(_query_first(query, "cwd") or "").strip(),
            headers=_parse_string_map(parameter_value(query, "headers")), use_proxy=_proxy_enabled(query),
            tool_timeout=tool_timeout, enabled_tools=_parse_enabled_tools(parameter_value(query, "enabled_tools")),
            stdio_error="stdio MCP servers require a command", remote_error="remote MCP servers require a URL")}
        last_action = _server_action_message(action, name)
    elif action == "import":
        if not isinstance(parsed := _parse_json_value(parameter_value(query, "config"), fallback=None), Mapping):
            raise McpPresetError("MCP config must be a JSON object")
        parsed_map = cast(Mapping[str, Any], parsed)
        if not isinstance(raw_servers := parsed_map.get("mcpServers", parsed_map), Mapping):
            raise McpPresetError("MCP config must contain mcpServers")
        servers: dict[str, MCPServerConfig] = {}
        for raw_name, raw_srv in cast(Mapping[object, object], raw_servers).items():
            if not isinstance(raw_name, str):
                raise McpPresetError("MCP server names must be strings")
            sname = _validated_server_name(raw_name)
            if not isinstance(raw_srv, Mapping):
                raise McpPresetError(f"MCP server '{sname}' must be an object")
            srv = cast(Mapping[str, Any], raw_srv)
            try:
                timeout_int = max(5, min(int(srv.get("toolTimeout", srv.get("tool_timeout", _DEFAULT_CUSTOM_TIMEOUT))), 600))
            except (TypeError, ValueError):
                timeout_int = _DEFAULT_CUSTOM_TIMEOUT
            if not isinstance(args_val := srv.get("args") or [], list) or not all(
                    isinstance(i, str) for i in cast(list[object], args_val)):
                raise McpPresetError(f"MCP server '{sname}' args must be a string array")
            if not isinstance(use_proxy := srv.get("useProxy", srv.get("use_proxy", False)), bool):
                raise McpPresetError(f"MCP server '{sname}' useProxy must be a boolean")
            meta_url: object = srv.get("oauthClientMetadataUrl", srv.get("oauth_client_metadata_url"))
            if meta_url is not None and not isinstance(meta_url, str):
                raise McpPresetError(f"MCP server '{sname}' oauthClientMetadataUrl must be a string")
            et_val: object = srv.get("enabledTools", srv.get("enabled_tools", ["*"]))
            enabled_tools = (cast(list[str], et_val) if isinstance(et_val, list)
                and all(isinstance(i, str) for i in cast(list[object], et_val)) else ["*"])
            servers[sname] = _build_mcp_server_config(transport_raw=str(srv.get("type", srv.get("transport",
                "")) or ""), command=str(srv.get("command") or "").strip(), url=str(srv.get("url") or "").strip(),
                auth_raw=srv.get("auth"), args=cast(list[str], args_val), env=_require_str_dict(srv.get("env") or {},
                sname, "env"), cwd=str(srv.get("cwd") or "").strip(),
                headers=_require_str_dict(srv.get("headers") or {}, sname, "headers"), use_proxy=use_proxy,
                tool_timeout=timeout_int, enabled_tools=enabled_tools, oauth_client_metadata_url=meta_url,
                stdio_error=f"MCP server '{sname}' stdio transport requires a command",
                remote_error=f"MCP server '{sname}' remote transport requires a URL")
        if not servers:
            raise McpPresetError("MCP config contains no servers")
        last_action = {"ok": True, "message": f"Imported {len(servers)} MCP server(s)."}
    else:
        raise McpPresetError(f"unknown MCP action '{action}'", status=404)
    for cfg in servers.values():
        _validate_proxy(cfg, config.network)
    delete_credentials = [n for n,
        c in servers.items() if (prev := config.tools.mcp_servers.get(n)) is not None and prev.auth == "oauth" and (c.auth != "oauth" or c.url != prev.url or c.oauth_client_metadata_url != prev.oauth_client_metadata_url)]
    config.tools.mcp_servers.update(servers)
    save_config(config, config_path)
    if delete_credentials:
        from nanobot.agent.tools.mcp_oauth import delete_mcp_oauth_credentials
        for n in delete_credentials:
            delete_mcp_oauth_credentials(n)
    return _restart_required_payload(config_path, last_action)

def ensure_mcp_oauth_server(query: QueryParams, *, config_path: Path | None = None,
    ) -> tuple[str, MCPServerConfig, NetworkConfig]:
    name = _validated_server_name((_query_first(query, "name") or "").strip())
    config = _load_cfg(config_path)
    cfg = config.tools.mcp_servers.get(name)
    preset = _preset_by_name_optional(name)
    if cfg is None or (preset is not None and any(_query_value(query, f.name) for f in preset.fields)):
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
    if (existing := config.tools.mcp_servers.get(name)) is None:
        preset = _preset_by_name(name)
        cfg = _materialize_server(preset, query, None)
    else:
        cfg = _clone_server(existing)
        cfg.use_proxy = _proxy_enabled(query, cfg.use_proxy)
    _validate_proxy(cfg, config.network)
    if (target := _desired_target(cfg, config.network)) is None:
        raise McpPresetError("Could not resolve MCP connection settings")
    config.tools.mcp_servers[name] = cfg
    save_config(config, config_path)
    return target

def mcp_presets_action(action: str, query: QueryParams, *, config_path: Path | None = None) -> dict[str, Any]:
    if not (name := (_query_first(query, 'name') or '').strip()):
        raise McpPresetError("missing MCP preset name")
    if action == "proxy":
        _save_mcp_proxy(name, query, config_path)
        return mcp_presets_payload(config_path=config_path)
    preset = _preset_by_name_optional(name)
    config = _load_cfg(config_path)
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
        if preset is None and existing is None:
            raise McpPresetError("unknown MCP server", status=404)
        removed_runtime_files, cleanup_error = False, ""
        if existing is not None:
            try:
                if existing.cwd:
                    cwd = Path(existing.cwd).expanduser().resolve(strict=False)
                    if cwd == (get_runtime_subdir("mcp") / name).resolve(strict=False) and cwd.exists():
                        cwd.unlink() if (cwd.is_symlink() or cwd.is_file()) else shutil.rmtree(cwd)
                        removed_runtime_files = True
            except OSError as exc:
                cleanup_error = str(exc)
            from nanobot.agent.tools.mcp_oauth import delete_mcp_oauth_credentials
            del config.tools.mcp_servers[name]
            save_config(config, config_path)
            delete_mcp_oauth_credentials(name)
        last_action = _action_message(action, preset) if preset is not None else _server_action_message(action, name)
        if removed_runtime_files:
            last_action.update(message=f"{last_action['message']} Removed managed runtime files.",
                managed_paths_removed=[f"runtime:mcp/{name}"], verification=["config_absent", "managed_paths_absent"])
        if cleanup_error:
            last_action.update(ok=False,
                message=f"{last_action['message']} Could not remove managed runtime files: {cleanup_error}",
                verification_failed=["managed_paths_absent"])
        return _restart_required_payload(config_path, last_action)
    if action == "test":
        raise McpPresetError("MCP preset test must run through the async test action", status=500)
    raise McpPresetError(f"unknown MCP preset action '{action}'", status=404)

def attach_mcp_hot_reload_result(payload: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    last_action = dict(payload.get("last_action") or {})
    base_message = str(last_action.get("message") or "").strip()
    if reload_message := str(result.get("message") or "").strip():
        last_action["message"] = f"{base_message} {reload_message}" if base_message else reload_message
    last_action.setdefault("ok", bool(result.get("ok", False)))
    return {**payload, "hot_reload": result, "requires_restart": bool(result.get("requires_restart")),
        "last_action": last_action}

async def mcp_presets_settings_action(action: str | None, query: QueryParams, *, reload_mcp: McpReload | None = None,
    apply_mcp_proxy: Callable[[str, str], None] | None = None, mcp_runtime_snapshot: Callable[[],
    MCPRuntimeSnapshot] | None = None, config: WebUISettingsConfig | None = None) -> dict[str, Any]:
    config_path = config.path if config is not None else None
    def _snap() -> MCPRuntimeSnapshot | None:
        return mcp_runtime_snapshot() if mcp_runtime_snapshot is not None else None
    if action is None:
        return await asyncio.to_thread(mcp_presets_payload, runtime_snapshot=_snap(), config_path=config_path)
    name = (_query_first(query, "name") or "").strip()
    if name.startswith("plugin-"):
        plugin_config = await asyncio.to_thread(_load_cfg, config_path)
        plugin_name = name.removeprefix("plugin-")
        plugins = await asyncio.to_thread(discover_agent_plugins, plugin_config.workspace_path)
        if name not in plugin_config.tools.mcp_servers and (
                plugin := next((item for item in plugins if item.name == plugin_name), None)) is not None:
            if action not in {"enable", "disable"}:
                raise McpPresetError("Agent Plugins support enable and disable actions only")
            await asyncio.to_thread(set_agent_plugin_enabled, plugin_config.workspace_path, plugin_name, action == "enable")
            payload = await asyncio.to_thread(mcp_presets_payload,
                last_action={"ok": True, "message": f"{plugin.display_name} {'enabled' if action == 'enable' else 'disabled'}."},
                config_path=config_path)
            if reload_mcp is not None:
                payload = attach_mcp_hot_reload_result(payload, await reload_mcp())
            return await asyncio.to_thread(attach_mcp_runtime_snapshot, payload, _snap(), config_path=config_path)
    if action == "proxy":
        if not name:
            raise McpPresetError("missing MCP preset name")
        if apply_mcp_proxy is None:
            raise McpPresetError("This gateway cannot apply MCP proxy changes", status=503)
        target = (await asyncio.to_thread(config.run_serialized, lambda p: _save_mcp_proxy(name, query, p))
            if config is not None else await asyncio.to_thread(_save_mcp_proxy, name, query, config_path))
        last_action = None
        try:
            apply_mcp_proxy(name, target)
        except Exception:
            last_action = {"ok": False, "message": "Proxy setting saved but MCP reconnect is unavailable"}
        return await asyncio.to_thread(mcp_presets_payload, last_action=last_action, config_path=config_path,
            runtime_snapshot=_snap())
    if action == "test":
        payload = await mcp_presets_test_action(query, config_path=config_path)
        return await asyncio.to_thread(attach_mcp_runtime_snapshot, payload, _snap(), config_path=config_path)
    if action == "reconnect":
        payload = await asyncio.to_thread(mcp_reconnect_action, query, config_path=config_path)
    elif config is not None:
        op = custom_mcp_action if action in _CUSTOM_ACTIONS else mcp_presets_action
        payload = await asyncio.to_thread(config.run_serialized, lambda p: op(action, query, config_path=p))
    else:
        payload = await asyncio.to_thread(custom_mcp_action if action in _CUSTOM_ACTIONS else mcp_presets_action,
            action, query)
    if reload_mcp is not None:
        payload = attach_mcp_hot_reload_result(payload, await reload_mcp())
    return await asyncio.to_thread(attach_mcp_runtime_snapshot, payload, _snap(), config_path=config_path)
