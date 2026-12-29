from __future__ import annotations

import asyncio
import inspect
import json
import platform
import re
import subprocess
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, NotRequired, TypedDict, cast
from zoneinfo import ZoneInfo

import httpx
from pydantic import ValidationError
from pydantic.alias_generators import to_snake

from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.agent.tools.sandbox_check import check_sandbox, sandbox_settings_status
from nanobot.build_info import COMMIT
from nanobot.channels._setup import channel_setup_spec
from nanobot.channels.connect import ChannelConnectError, ChannelConnector, ManagedChannelConnector
from nanobot.channels.contracts import (
    RouteFieldType,
    channel_instance_config,
    channel_update_instance_config,
)
from nanobot.config.schema import Config
from nanobot.llm_usage import llm_usage_payload
from nanobot.optional_features import OptionalFeatureError, with_channel_runtime_status
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.security.workspace_access import workspace_sandbox_status
from nanobot.update_channel import UpdateChannelRequest
from nanobot.update_guidance import installation_method
from nanobot.update_jobs import UpdateJobNotFoundError, read_update_job
from nanobot.update_plan import (
    UpdatePlan,
    UpdatePlanNotFoundError,
    UpdatePlanRequest,
    inspect_update_installation,
    preview_release_update,
    read_release_plan,
    review_plan,
)
from nanobot.update_service import (
    UpdateExecutionRequest,
    UpdateJobRequest,
    UpdateJobService,
    UpdateRetryRequest,
)
from nanobot.webui.settings_capabilities import network_safety_payload
from nanobot.webui.settings_contracts import (
    MutationParams,
    QueryParams,
    SettingsRequest,
    SettingsRouteResult,
    WebUISettingsError,
    bounded_int_param_alias,
    flag_param,
    query_first,
)
from nanobot.webui.settings_runtime import runtime_config_payload

if TYPE_CHECKING:
    from nanobot.channels.plugin import ChannelPlugin
    from nanobot.webui.settings_services import WebUISettingsServices

LoadChannelPlugin = Callable[[str], "ChannelPlugin"]
ListPendingPairings = Callable[[], Iterable[dict[str, Any]]]
SettingsOperation = Callable[..., Any]

@dataclass(frozen=True)
class SystemSettingsOperations:
    update_runtime_config: SettingsOperation
    cli_apps_payload: SettingsOperation
    cli_apps_action: SettingsOperation
    nanobot_features_payload: SettingsOperation
    nanobot_features_action: SettingsOperation
    nanobot_feature_instance_target: SettingsOperation
    validate_channel_config: SettingsOperation
    load_channel_plugin: LoadChannelPlugin
    list_pending: ListPendingPairings
    approve_code: SettingsOperation
    deny_code: SettingsOperation
    mcp_presets_action: SettingsOperation
    reload_mcp: SettingsOperation
    apply_mcp_proxy: Callable[[str, str], None] | None
    mcp_runtime_snapshot: Callable[[], MCPRuntimeSnapshot] | None
    check_for_update: Callable[[], Awaitable[dict[str, Any]]]
    channel_feature_action: SettingsOperation | None = None
    channel_runtime_status: Callable[[], dict[str, Any]] | None = None

class GatewayEnvironmentPayload(TypedDict):
    python_version: str
    os: str
    os_version: str
    architecture: str

class SystemSettingsPayload(TypedDict):
    runtime_config: dict[str, Any]
    runtime: dict[str, Any]
    usage: NotRequired[dict[str, Any]]
    advanced: dict[str, Any]
    version: dict[str, Any]
    environment: GatewayEnvironmentPayload
    docs: dict[str, Any]
_DOCS_STABLE_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:\.post\d+)?$")
_DOCS_LATEST_URL = "https://nanobot.wiki/docs/latest"
_SKIP_FIELD = object()

def docs_version(version: str) -> str:
    normalized = version.strip()
    return normalized if _DOCS_STABLE_VERSION_RE.fullmatch(normalized) else 'latest'

def docs_payload(version: str) -> dict[str, Any]:
    selected_version = docs_version(version)
    base_url = f"https://nanobot.wiki/docs/{selected_version}"
    return {"version": selected_version, "base_url": base_url,
        "chat_apps_url": f"{base_url}/getting-started/chat-apps", "latest_url": _DOCS_LATEST_URL}

def system_settings_payload(config: Config, *, config_path: Path, version: str, include_usage: bool = True,
    ) -> SystemSettingsPayload:
    defaults = config.agents.defaults
    exec_config = config.tools.exec
    sandbox_status = workspace_sandbox_status(restrict_to_workspace=config.tools.restrict_to_workspace,
        workspace=config.workspace_path)
    payload: SystemSettingsPayload = {"runtime_config": runtime_config_payload(config),
        "runtime": {"config_path": str(config_path.expanduser()), "workspace_path": str(config.workspace_path),
        "gateway_host": config.gateway.host, "gateway_port": config.gateway.port,
        "dream": {"schedule": defaults.dream.describe_schedule()}},
        "advanced": {"restrict_to_workspace": config.tools.restrict_to_workspace,
        "workspace_sandbox": sandbox_status.as_dict(), **network_safety_payload(config),
        "mcp_server_count": len(config.tools.mcp_servers), "exec_enabled": exec_config.enable,
        "exec_max_runtime_limit": exec_config.max_runtime_limit, "exec_sandbox": exec_config.sandbox or None,
        "exec_sandbox_status": sandbox_settings_status(exec_config, config.workspace_path),
        "exec_path_prepend_set": bool(exec_config.path_prepend),
        "exec_path_append_set": bool(exec_config.path_append)}, "version": {"current": version, "commit": COMMIT},
        "environment": {"python_version": platform.python_version(), "os": platform.system(),
        "os_version": platform.release(), "architecture": platform.machine()}, "docs": docs_payload(version)}
    if include_usage:
        payload["usage"] = llm_usage_payload(timezone_name=defaults.timezone)
    return payload

def settings_usage_payload(config: Config, *, details: bool = False) -> dict[str, Any]:
    return llm_usage_payload(timezone_name=config.agents.defaults.timezone, view="models" if details else "overview")

def update_agent_system_settings(config: Config, query: QueryParams) -> tuple[bool, bool]:
    defaults = config.agents.defaults
    before = defaults.model_copy()
    timezone = query_first(query, "timezone")
    if timezone is not None:
        timezone = timezone.strip()
        if not timezone:
            raise WebUISettingsError("timezone is required")
        try:
            ZoneInfo(timezone)
        except Exception:
            raise WebUISettingsError("invalid timezone") from None
        defaults.timezone = timezone
        defaults.timezone_mode = "manual"
    if (tool_hint_max_length := bounded_int_param_alias(query, 'tool_hint_max_length', 'toolHintMaxLength', 20, 500)) is not None:
        defaults.tool_hint_max_length = tool_hint_max_length
    restart = defaults.timezone != before.timezone or defaults.tool_hint_max_length != before.tool_hint_max_length
    return defaults != before, restart

def save_channel_config_values(config: Config, name: str, raw_values: dict[str, Any],
    instance_id: str = "default", *, load_channel_plugin: LoadChannelPlugin) -> list[str]:
    if not name:
        raise WebUISettingsError("missing channel name")
    try:
        plugin = load_channel_plugin(name)
    except ImportError:
        raise WebUISettingsError(f"unknown channel '{name}'", status=404) from None
    if (setup_spec := channel_setup_spec(name, plugin=plugin)) is None:
        raise WebUISettingsError(f"channel '{name}' cannot be configured from WebUI", status=404)
    field_types = setup_spec.route_field_types
    if not raw_values:
        return []
    section = getattr(config.channels, name, None)
    channel_config = channel_instance_config(plugin, section, instance_id=instance_id)
    saved: list[str] = []
    prefix = f"channels.{name}."
    for raw_key, raw_value in raw_values.items():
        if not raw_key:
            raise WebUISettingsError("channel settings payload contains an invalid key")
        field = raw_key[len(prefix) :] if raw_key.startswith(prefix) else raw_key
        if (value_type := field_types.get(field)) is None:
            raise WebUISettingsError(f"'{raw_key}' cannot be configured from WebUI")
        if (value := (None if setup_spec.fields[field].inheritable and raw_value in (None, '') else coerce_channel_value(raw_key, raw_value, value_type))) is _SKIP_FIELD:
            continue
        assign_channel_config_value(channel_config, field, value, inheritable=setup_spec.fields[field].inheritable)
        saved.append(raw_key)
    try:
        updated_section = channel_update_instance_config(plugin, section, channel_config, instance_id=instance_id)
    except ValueError as exc:
        raise WebUISettingsError(f"Invalid {name} configuration: {exc}", status=400) from exc
    setattr(config.channels, name, updated_section)
    return saved

def coerce_channel_value(raw_key: str, raw_value: Any, value_type: RouteFieldType) -> Any:
    kind, allowed = value_type if isinstance(value_type, tuple) else (value_type, None)
    if kind in {"string", "secret"}:
        if kind == "secret" and raw_value is None:
            return ""
        value = raw_value.strip() if isinstance(raw_value, str) else str(raw_value)
        return _SKIP_FIELD if kind == "secret" and not value else value
    if kind == "list":
        if raw_value is None:
            return []
        if isinstance(raw_value, str):
            return [item.strip() for item in raw_value.split(",") if item.strip()]
        if isinstance(raw_value, list):
            return [s for item in cast(list[Any], raw_value) if (s := str(item).strip())]
        raise WebUISettingsError(f"'{raw_key}' must be a comma-separated list")
    if kind in {"int", "float"}:
        if raw_value in (None, ""):
            return _SKIP_FIELD
        try:
            return (int if kind == "int" else float)(raw_value)
        except (TypeError, ValueError) as exc:
            raise WebUISettingsError(f"'{raw_key}' must be a number") from exc
    if kind == "json":
        if raw_value in (None, ""):
            return _SKIP_FIELD
        try:
            value = json.loads(raw_value) if isinstance(raw_value, str) else raw_value
        except (TypeError, ValueError) as exc:
            raise WebUISettingsError(f"'{raw_key}' must be valid JSON") from exc
        if not isinstance(value, dict):
            raise WebUISettingsError(f"'{raw_key}' must be a JSON object")
        return cast(dict[str, Any], value)
    if kind == "bool":
        if isinstance(raw_value, bool):
            return raw_value
        if (value := str(raw_value).strip().lower()) in {"true", "1", "yes", "on"}:
            return True
        if value in {"false", "0", "no", "off"}:
            return False
        raise WebUISettingsError(f"'{raw_key}' must be true or false")
    if kind == "enum":
        if not (value := raw_value.strip() if isinstance(raw_value, str) else str(raw_value)):
            return _SKIP_FIELD
        if allowed is None or value not in allowed:
            raise WebUISettingsError(f"'{raw_key}' must be one of: {', '.join(sorted(allowed or ()))}")
        return value
    raise WebUISettingsError(f"'{raw_key}' has an unsupported field type")

def assign_channel_config_value(channel_config: dict[str, Any], field: str, value: Any, *,
    inheritable: bool = False) -> None:
    target = channel_config
    parts = field.split(".")
    for part in parts[:-1]:
        current: object = target.get(part)
        if not isinstance(current, dict):
            current = {}
            target[part] = current
        target = cast(dict[str, Any], current)
    key = parts[-1]
    if inheritable:
        target.pop(to_snake(key), None)
        if value is None:
            target.pop(key, None)
            return
    target[key] = value

def pairing_payload(list_pending: ListPendingPairings, last_action: dict[str, Any] | None = None, *,
    now: float | None = None) -> dict[str, Any]:
    current_time = time.time() if now is None else now
    requests: list[dict[str, Any]] = []
    for item in list_pending():
        expires_at = float(item.get("expires_at", 0) or 0)
        created_at = float(item.get("created_at", 0) or 0)
        delivery_status = item.get("delivery_status")
        requests.append({"code": str(item.get("code", "")), "channel": str(item.get("channel", "")),
            "sender_id": str(item.get("sender_id", "")),
            "created_at_ms": int(created_at * 1000) if created_at else None,
            "expires_at_ms": int(expires_at * 1000) if expires_at else None, "expires_in_seconds": (
            max(0, int(expires_at - current_time)) if expires_at else None), **(
            {"delivery_status": delivery_status} if isinstance(delivery_status, str)
            and delivery_status in {"sending", "sent", "failed"} else {})})
    payload: dict[str, Any] = {"requests": requests}
    if last_action is not None:
        payload["last_action"] = last_action
    return payload

class SystemSettingsHandler:
    def __init__(self, settings: WebUISettingsServices, logger: Any, admission: RuntimeAdmission) -> None:
        self.settings = settings
        self.logger = logger
        self._admission = admission
        self._channel_connectors: dict[str, ChannelConnector] = {}
        self._pending_channel_restarts: set[str] = set()
        self._remove_pending_work: Callable[[], None] | None = None
        self._closing_connectors = False
        self._update_jobs = UpdateJobService()
        self._remove_update_work: Callable[[], None] | None = None
        self._sandbox_check_running = False

    def _error_result(self, exc: Exception, log_msg: str, *args: object) -> SettingsRouteResult:
        status = getattr(exc, "status", 500)
        if status >= 500:
            self.logger.exception(log_msg, *args)
        return SettingsRouteResult.failure(status, getattr(exc, "message", str(exc)))

    async def close(self) -> None:
        await self._update_jobs.close()
        if self._remove_update_work is not None:
            self._remove_update_work()
            self._remove_update_work = None
        connectors = tuple(self._channel_connectors.items())
        self._closing_connectors = True
        try:
            for channel_name, connector in connectors:
                if not callable(close := getattr(connector, "close", None)):
                    continue
                try:
                    result = close()
                    if inspect.isawaitable(result):
                        await result
                    if isinstance(connector, ManagedChannelConnector) and not connector.has_pending_work:
                        del self._channel_connectors[channel_name]
                except Exception:
                    self.logger.exception("failed to close {} WebUI connector", channel_name)
            if not self._channel_connectors and self._remove_pending_work is not None:
                self._remove_pending_work()
                self._remove_pending_work = None
        finally:
            self._closing_connectors = False

    async def handle(self, action: str, request: SettingsRequest, operations: SystemSettingsOperations, *,
        channel_name: str | None = None, connect_action: str | None = None) -> SettingsRouteResult:
        if action == "sandbox-check":
            if self._sandbox_check_running:
                return SettingsRouteResult.failure(409, "sandbox_check_busy")
            self._sandbox_check_running = True
            try:
                config = await asyncio.to_thread(self.settings.config.load)
                return SettingsRouteResult.success({
                    "sandbox": await check_sandbox(config.tools.exec, config.workspace_path)})
            finally:
                self._sandbox_check_running = False
        if action == "runtime-config-update":
            if not isinstance((values := (request.payload or {}).get("values")), dict):
                return SettingsRouteResult.failure(400, "Runtime settings must be an object")
            try:
                return SettingsRouteResult.success(await asyncio.to_thread(
                    self.settings.mutate, operations.update_runtime_config, values, local_browser=request.local_browser),
                    decorate_restart=True)
            except WebUISettingsError as exc:
                return SettingsRouteResult.failure(exc.status, exc.message)
        if action == "cli-list":
            try:
                return SettingsRouteResult.success(await operations.cli_apps_payload(
                    installed_only=flag_param(request.query, "installed_only"), config_path=self.settings.config.path))
            except Exception:
                self.logger.exception("failed to load CLI Apps payload")
                return SettingsRouteResult.failure(500, "failed to load CLI Apps")
        if action.startswith("cli-"):
            sub = action.removeprefix("cli-")
            try:
                return SettingsRouteResult.success(await asyncio.to_thread(
                    operations.cli_apps_action, sub, request.query, config_path=self.settings.config.path))
            except WebUISettingsError as exc:
                return SettingsRouteResult.failure(exc.status, exc.message)
            except Exception as exc:
                return self._error_result(exc, "CLI Apps action '{}' failed", sub)
        if action == "features-list":
            try:
                payload = await asyncio.to_thread(operations.nanobot_features_payload, config_path=self.settings.config.path)
            except Exception:
                self.logger.exception("failed to load nanobot features")
                return SettingsRouteResult.failure(500, "failed to load nanobot features")
            return SettingsRouteResult.success(self._with_channel_runtime_status(payload, operations), decorate_restart=True)
        if action in {"features-enable", "features-disable"}:
            sub = action.removeprefix("features-")
            install_only = sub == "enable" and flag_param(request.query, "install_only")
            try:
                payload = await self._run_feature_action(request, sub, request.query, operations)
            except OptionalFeatureError as exc:
                return SettingsRouteResult.failure(exc.status, exc.message)
            except Exception as exc:
                return self._error_result(exc, "nanobot feature action '{}' failed", sub)
            name = query_first(request.query, "name") or ""
            if install_only and payload.get("requires_restart"):
                self._pending_channel_restarts.add(name.strip())
            if not install_only:
                payload = await self._apply_feature_runtime_change(sub, request.query, payload, operations)
            payload = self._with_channel_runtime_status(payload, operations)
            reason = (f"feature:{name}" if install_only or payload.get("installed_now") or not any(
                row["name"] == name and row["type"] == "channel" for row in payload["features"]) else f"channel:{name}")
            return SettingsRouteResult.success(payload, decorate_restart=True, restart_reason=reason)
        if action == "channel-validate":
            name = (query_first(request.query, "name") or "").strip()
            instance_id = (query_first(request.query, "instance_id") or "default").strip()
            try:
                return SettingsRouteResult.success(await asyncio.to_thread(operations.validate_channel_config,
                    name, self.parse_channel_values(request), instance_id=instance_id))
            except WebUISettingsError as exc:
                return SettingsRouteResult.failure(exc.status, exc.message)
            except Exception:
                self.logger.exception("failed to validate channel '{}' settings", name)
                return SettingsRouteResult.failure(500, "failed to validate channel settings")
        if action == "channel-configure":
            name = (query_first(request.query, "name") or "").strip()
            instance_id = (query_first(request.query, "instance_id") or "default").strip()
            try:
                raw_vals = self.parse_channel_values(request)
                saved = await asyncio.to_thread(self.settings.config.update, lambda cfg: save_channel_config_values(
                    cfg, name, raw_vals, instance_id, load_channel_plugin=operations.load_channel_plugin))
            except WebUISettingsError as exc:
                return SettingsRouteResult.failure(exc.status, exc.message)
            except Exception:
                self.logger.exception("failed to save channel '{}' settings", name)
                return SettingsRouteResult.failure(500, "failed to save channel settings")
            payload: dict[str, Any] = {"name": name, "saved": True, "saved_keys": saved}
            if not flag_param(request.query, "enable"):
                features = await asyncio.to_thread(self._nanobot_features_payload, operations)
                payload["nanobot_features"] = self._with_channel_runtime_status(features, operations)
                return SettingsRouteResult.success(payload, decorate_restart=True, restart_payload_key="nanobot_features")
            feature_query = {"name": [name], **({"instance_id": [instance_id]} if instance_id else {})}
            try:
                features = await self._run_feature_action(request, "enable", feature_query, operations)
            except OptionalFeatureError as exc:
                return SettingsRouteResult.failure(exc.status, f"Settings saved, but {exc.message}")
            except Exception as exc:
                self.logger.exception("failed to enable channel '{}' after settings save", name)
                return SettingsRouteResult.failure(500, f"Settings saved, but enabling {name} failed: {exc}")
            features = await self._apply_feature_runtime_change("enable", feature_query, features, operations)
            payload["nanobot_features"] = self._with_channel_runtime_status(features, operations)
            return SettingsRouteResult.success(payload, decorate_restart=True,
                restart_reason=f"feature:{name}" if name in self._pending_channel_restarts else f"channel:{name}",
                restart_payload_key="nanobot_features")
        if action == "channel-connect" and channel_name and connect_action:
            self._admission.check()
            try:
                if (connector := self._channel_connectors.get(channel_name)) is None:
                    plugin = operations.load_channel_plugin(channel_name)
                    if self._remove_pending_work is None:
                        self._remove_pending_work = self._admission.register_pending_work(lambda: self._closing_connectors or any(not isinstance(c,
                            ManagedChannelConnector) or c.has_pending_work for c in self._channel_connectors.values()))
                    connector = plugin.load_connector()
                    self._channel_connectors[channel_name] = connector
            except ImportError:
                return SettingsRouteResult.failure(404, f"channel '{channel_name}' does not support connect")
            try:
                query = request.query
                if isinstance(query, MutationParams):
                    query = {k: ["true" if v else "false"] if isinstance(v, bool) else [str(v)] for k,
                        v in query.values.items() if k not in {"channel", "values",
                        "authorization_response"} and v is not None and isinstance(v, (str, bool, int, float))}
                payload = await connector.handle(connect_action, query)
            except ChannelConnectError as exc:
                return SettingsRouteResult.failure(exc.status, exc.message)
            except Exception:
                self.logger.exception("failed to run {} WebUI connect action for {}", connect_action, channel_name)
                return SettingsRouteResult.failure(500, f"failed to {connect_action} {channel_name} connection")
            if payload.get("status") != "succeeded":
                return SettingsRouteResult.success(payload)
            target = {"name": [channel_name], **({"instance_id": [str(payload["instance_id"])]} if payload.get("instance_id") else {})}
            try:
                features = await self._run_feature_action(request, "enable", target, operations)
            except OptionalFeatureError as exc:
                features = self.feature_runtime_fallback(self._nanobot_features_payload(operations),
                    message=f"{channel_name} connected, but enabling channel support failed: {exc.message}")
            else:
                features = await self._apply_feature_runtime_change("enable", target, features, operations)
            return SettingsRouteResult.success({**payload,
                "nanobot_features": self._with_channel_runtime_status(features, operations)}, decorate_restart=True,
                restart_reason=f"feature:{channel_name}" if channel_name in self._pending_channel_restarts else f"channel:{channel_name}",
                restart_payload_key="nanobot_features")
        if action == "pairing-list":
            return SettingsRouteResult.success(pairing_payload(operations.list_pending))
        if action in {"pairing-approve", "pairing-deny"}:
            if not (code := (query_first(request.query, "code") or "").strip()):
                return SettingsRouteResult.failure(400, "Missing pairing code")
            if action == "pairing-approve":
                if (result := operations.approve_code(code)) is None:
                    return SettingsRouteResult.failure(404, "Pairing code not found or expired")
                channel, sender_id = result
                return SettingsRouteResult.success(pairing_payload(operations.list_pending, {"ok": True,
                    "action": "approve", "message": f"Approved {sender_id} for {channel}", "channel": channel,
                    "sender_id": sender_id, "code": code}))
            return (SettingsRouteResult.failure(404, "Pairing code not found or expired")
                if not operations.deny_code(code) else SettingsRouteResult.success(pairing_payload(
                    operations.list_pending, {"ok": True, "action": "deny", "message": f"Denied pairing code {code}", "code": code})))
        if action == "mcp-list" or action.startswith("mcp-"):
            sub = None if action == "mcp-list" else action.removeprefix("mcp-")
            try:
                payload = await operations.mcp_presets_action(sub, request.query,
                    reload_mcp=operations.reload_mcp, apply_mcp_proxy=operations.apply_mcp_proxy,
                    mcp_runtime_snapshot=operations.mcp_runtime_snapshot, config=self.settings.config)
            except Exception as exc:
                return self._error_result(exc, "MCP preset action '{}' failed", sub or "list")
            return SettingsRouteResult.success(payload, decorate_restart=True)
        if action == "version-check":
            try:
                update_info = await operations.check_for_update()
            except Exception as exc:
                self.logger.warning("version check failed ({})", type(exc).__name__)
                return SettingsRouteResult.failure(500, "version check failed")
            if query_first(request.query, "channel_status") == "1":
                try:
                    method = installation_method(await asyncio.to_thread(inspect_update_installation))
                except (RuntimeError, ValueError, OSError, subprocess.SubprocessError):
                    method = None
                return SettingsRouteResult.success({**update_info,
                    "can_change_channel": self.allow_feature_package_install(request), "installation_method": method})
            return (SettingsRouteResult.failure(409,
                "No verified update result is available. Open this gateway's current WebUI to check its release channel.")
                if update_info["releaseStatus"]["state"] not in {"available", "current", "ahead"}
                else SettingsRouteResult.success({"updateAvailable": update_info["updateAvailable"]}))
        if action == "update-channel":
            if not self.allow_feature_package_install(request):
                return SettingsRouteResult.failure(403, "Changing update channels requires package-install permission.")
            try:
                options = UpdateChannelRequest.model_validate(request.payload or {})
            except (ValidationError, ValueError):
                return SettingsRouteResult.failure(400, "Invalid update channel request")
            try:
                self._admission.check()
                selection = self._update_jobs.change_channel(options)
            except (RuntimeError, ValueError, OSError, KeyError) as exc:
                self.logger.warning("could not change update channel ({})", type(exc).__name__)
                return SettingsRouteResult.failure(409, "Could not change channels. Finish or recover any pending update, then check again.")
            return SettingsRouteResult.success({"channel": selection.channel, "revision": selection.revision})
        if action in {"update-plan-create", "update-plan-read"}:
            plan_id = query_first(request.query, "id") or ""
            try:
                if (plan_opts := UpdatePlanRequest.model_validate(request.payload or {}) if action == "update-plan-create" else None) is None:
                    UpdatePlan.canonical_id(plan_id)
            except (ValidationError, ValueError):
                return SettingsRouteResult.failure(400, "Invalid update plan request")
            try:
                if plan_opts is not None:
                    plan = await preview_release_update(
                        plan_opts.channel, restart_running=plan_opts.restart_running, extras=plan_opts.extras)
                    review = review_plan(plan, plan.installation)
                else:
                    review = await read_release_plan(plan_id)
            except UpdatePlanNotFoundError:
                return SettingsRouteResult.failure(404, "The update plan is no longer available. Check again.")
            except (RuntimeError, ValueError, OSError, subprocess.SubprocessError, httpx.HTTPError) as exc:
                self.logger.warning("could not inspect the gateway's update plan ({})", type(exc).__name__)
                return SettingsRouteResult.failure(409, "Could not verify an update plan for this installation. No update was started.")
            return SettingsRouteResult.success({"plan": review.model_dump(mode="json"),
                "installation_allowed": self.allow_feature_package_install(request),
                "execution_available": review.execution_blocked_reason is None})
        if action == "update-job-read":
            return await self._update_job(request)
        if action in {"update-job-prepare", "update-job-settle"}:
            if not self.allow_feature_package_install(request):
                return SettingsRouteResult.failure(
                    403, "Preparing updates from a remote WebUI is disabled. Use localhost or enable remote package installation.")
            try:
                job_opts = UpdateJobRequest.model_validate(request.payload or {})
            except (ValidationError, ValueError):
                return SettingsRouteResult.failure(400, "Invalid update job request")
            try:
                self._admission.check()
                if action == "update-job-prepare":
                    if self._remove_update_work is None:
                        self._remove_update_work = self._admission.register_pending_work(self._update_jobs.has_pending_work)
                    job = self._update_jobs.prepare(job_opts.id)
                else:
                    job = self._update_jobs.settle(job_opts.id)
            except (UpdatePlanNotFoundError, UpdateJobNotFoundError):
                return SettingsRouteResult.failure(404, "This saved update is no longer available. Check again.")
            except (RuntimeError, ValueError, OSError, KeyError) as exc:
                self.logger.warning("could not accept an update preparation action ({})", type(exc).__name__)
                return SettingsRouteResult.failure(409, "Could not accept this preparation action. Read the saved update state before trying again.")
            return SettingsRouteResult.success({"job": job.model_dump(mode="json")})
        if action in {"update-job-execute", "update-job-retry"}:
            if not self.allow_feature_package_install(request):
                return SettingsRouteResult.failure(
                    403, "Updating from a remote WebUI is disabled. Use localhost or enable remote package installation.")
            try:
                exec_opts = (UpdateRetryRequest if action == "update-job-retry" else UpdateExecutionRequest).model_validate(request.payload or {})
            except (ValidationError, ValueError):
                return SettingsRouteResult.failure(400, "Confirm the saved update plan and its gateway restart.")
            try:
                self._admission.check()
                job = await self._update_jobs.execute(exec_opts.id,
                    previous_confirmation_id=exec_opts.previous_confirmation_id if isinstance(exec_opts, UpdateRetryRequest) else None)
            except UpdateJobNotFoundError:
                return SettingsRouteResult.failure(404, "No saved update job is available. Review and prepare the update first.")
            except (RuntimeError, ValueError, OSError, KeyError) as exc:
                self.logger.warning("could not confirm an update handoff ({})", type(exc).__name__)
                return SettingsRouteResult.failure(409, "Could not confirm this update. Read its saved state before starting a new review.")
            return SettingsRouteResult.success({"job": job.model_dump(mode="json")})
        return SettingsRouteResult.failure(404, "unknown settings action")

    async def _update_job(self, request: SettingsRequest) -> SettingsRouteResult:
        plan_id = query_first(request.query, "id") or ""
        try:
            UpdatePlan.canonical_id(plan_id)
        except ValueError:
            return SettingsRouteResult.failure(400, "Invalid update job identifier")
        try:
            job = await asyncio.to_thread(read_update_job, plan_id)
        except UpdateJobNotFoundError:
            return SettingsRouteResult.failure(404, "No saved update job is available for this installation.")
        except (ValueError, OSError, KeyError) as exc:
            self.logger.warning("could not read the gateway's update job ({})", type(exc).__name__)
            return SettingsRouteResult.failure(409, "Could not read this update's saved state. No recovery action was started.")
        return SettingsRouteResult.success({"job": job.model_dump(mode="json")})

    def _nanobot_features_payload(self, operations: SystemSettingsOperations) -> dict[str, Any]:
        return operations.nanobot_features_payload(config_path=self.settings.config.path)

    async def _run_feature_action(self, request: SettingsRequest, action: str, query: QueryParams,
        operations: SystemSettingsOperations) -> dict[str, Any]:
        allow_install = action != "enable" or self.allow_feature_package_install(request)
        return await asyncio.to_thread(
            self.settings.mutate, operations.nanobot_features_action, action, query, allow_install=allow_install)

    def _with_channel_runtime_status(self, payload: dict[str, Any], operations: SystemSettingsOperations,
        ) -> dict[str, Any]:
        if operations.channel_runtime_status is not None:
            try:
                payload = with_channel_runtime_status(payload, operations.channel_runtime_status())
            except Exception:
                self.logger.exception("failed to load channel runtime status")
        return {**payload, "features": [{**f,
            "restart_pending": f["name"] in self._pending_channel_restarts} if f["type"] == "channel" else f for f in payload["features"]]}

    async def _apply_feature_runtime_change(self, action: str, query: QueryParams, payload: dict[str, Any],
        operations: SystemSettingsOperations) -> dict[str, Any]:
        name = (query_first(query, "name") or "").strip()
        if payload.get("installed_now") and any(
            row["name"] == name and row["type"] == "channel" for row in payload["features"]):
            self._pending_channel_restarts.add(name)
        if action == "enable" and name in self._pending_channel_restarts:
            return self.feature_runtime_fallback(payload, message="Restart nanobot to load the newly installed channel dependencies.")
        if operations.channel_feature_action is None or not name:
            return payload
        try:
            result = operations.channel_feature_action(action, name, operations.nanobot_feature_instance_target(query))
            if inspect.isawaitable(result):
                result = await result
        except Exception as exc:
            self.logger.exception("failed to apply channel '{}' without restart", name)
            return self.feature_runtime_fallback(payload, message=f"{name} channel config was saved, but hot reload failed: {exc}")
        if not isinstance(result, dict) or not (typed := cast(dict[str, Any], result)).get("handled"):
            return payload
        updated = {**payload, "requires_restart": bool(typed.get("requires_restart"))}
        if isinstance(message := typed.get("message"), str) and message:
            last_action = self._hot_reload_action(
                payload, message, hot_reload=bool(typed.get("ok")) and not updated["requires_restart"])
            if "ok" in typed:
                last_action["ok"] = bool(typed["ok"])
            updated["last_action"] = last_action
        return updated

    @staticmethod
    def _hot_reload_action(payload: dict[str, Any], message: str, *, hot_reload: bool) -> dict[str, Any]:
        last_action = dict(payload.get("last_action") or {})
        previous = last_action.get("message")
        last_action["message"] = f"{previous}. {message}" if isinstance(previous, str) and previous else message
        last_action["hot_reload"] = hot_reload
        return last_action

    @staticmethod
    def feature_runtime_fallback(payload: dict[str, Any], *, message: str) -> dict[str, Any]:
        return {**payload, "requires_restart": True,
            "last_action": SystemSettingsHandler._hot_reload_action(payload, message, hot_reload=False)}

    @staticmethod
    def parse_channel_values(request: SettingsRequest) -> dict[str, Any]:
        if request.payload is None or "values" not in request.payload:
            return {}
        if not isinstance((values := request.payload.get("values")), dict):
            raise WebUISettingsError("channel settings payload must be a JSON object")
        return cast(dict[str, Any], values)

    def allow_feature_package_install(self, request: SettingsRequest) -> bool:
        if request.local_browser:
            return True
        try:
            return bool(self.settings.config.load().tools.webui_allow_remote_package_install)
        except Exception:
            self.logger.exception("failed to load remote package install policy")
            return False
