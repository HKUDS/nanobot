"""Authenticated WebUI routes and runtime RPC bridge for Agent Plugin interactive pages."""

from __future__ import annotations

import asyncio
import hmac
import json
import re
from hashlib import sha256
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol, cast

from aiohttp import web
from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.agent.plugins import (
    PluginWebUIViewError,
    VerifiedPluginWebUIDocument,
    discover_agent_plugins,
    load_authorized_agent_plugin_webui_document,
    plugin_webui_view_state,
    update_agent_plugin_webui_authorization,
)
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.runtime_extensions import WebUIExtensionRequestError
from nanobot.webui.http_utils import (
    bearer_token,
    http_error,
    http_json_response,
    read_bounded_json_body,
    trusted_proxy_peer,
)
from nanobot.webui.mutation import MutationResult

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.webui.gateway_tokens import GatewayTokenStore
    from nanobot.webui.settings_services import WebUISettingsServices

PLUGIN_VIEWS_LIST_PATH = "/api/webui/plugin-views"
PLUGIN_VIEW_DOCUMENT_RE = re.compile(
    r"^/api/webui/plugin-views/([a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?)/([a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?)$"
)
PLUGIN_VIEW_REQUEST_RE = re.compile(
    r"^/api/webui/plugin-views/([a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?)/([a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?)/request$"
)
PLUGIN_VIEW_REQUEST_BODY_BYTES = 36 * 1024

_SAFE_JSON_HEADERS: list[tuple[str, str]] = [
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
]


class PluginWebUIRuntimeDispatcher(Protocol):
    """Narrow runtime-extension capability consumed by the WebUI plugin page service."""

    def has_webui_worker(
        self,
        plugin_name: str,
        *,
        expected_fingerprint: str | None = None,
    ) -> bool: ...

    def webui_worker_identity(
        self,
        plugin_name: str,
    ) -> tuple[str, int | None] | None: ...

    async def request_webui(
        self,
        plugin_name: str,
        *,
        view_id: str,
        expected_fingerprint: str,
        method: str,
        params: dict[str, Any],
        workspace: Path | None = None,
    ) -> object: ...


def is_plugin_view_body_path(raw_path: str) -> bool:
    path = raw_path.split("?", 1)[0]
    return PLUGIN_VIEW_REQUEST_RE.fullmatch(path) is not None


class WebUIPluginViewsService:
    """Own discovery, separate authorization, verified byte loading, and dedicated runtime RPC."""

    def __init__(
        self,
        *,
        settings: WebUISettingsServices,
        tokens: GatewayTokenStore,
        ws_config: WebSocketConfig,
        runtime_extensions: PluginWebUIRuntimeDispatcher | None = None,
    ) -> None:
        self._settings = settings
        self._tokens = tokens
        self._ws_config = ws_config
        self._runtime_extensions = runtime_extensions

    def _runtime_ready(self, cfg: Config, plugin_name: str, fingerprint: str) -> bool:
        runtime_auth = cfg.plugins.runtime.get(plugin_name)
        if (
            runtime_auth is None
            or not runtime_auth.enabled
            or runtime_auth.fingerprint.strip().lower() != fingerprint
            or "webui.request" not in runtime_auth.capabilities
        ):
            return False
        return bool(
            fingerprint
            and self._runtime_extensions is not None
            and self._runtime_extensions.has_webui_worker(
                plugin_name,
                expected_fingerprint=fingerprint,
            )
        )

    def _authorization_epoch(
        self,
        cfg: Config,
        doc: VerifiedPluginWebUIDocument,
    ) -> str:
        webui_auth = cfg.plugins.webui.get(doc.plugin_name)
        runtime_auth = cfg.plugins.runtime.get(doc.plugin_name)
        worker_identity = (
            self._runtime_extensions.webui_worker_identity(doc.plugin_name)
            if self._runtime_extensions is not None
            else None
        )
        material = json.dumps(
            {
                "plugin": doc.plugin_name,
                "view": doc.view_id,
                "package_fp": doc.fingerprint,
                "grant_id": doc.grant_id,
                "webui_views": sorted(webui_auth.views) if webui_auth is not None else [],
                "runtime_enabled": bool(runtime_auth is not None and runtime_auth.enabled),
                "runtime_fp": (
                    runtime_auth.fingerprint.strip().lower() if runtime_auth is not None else ""
                ),
                "runtime_caps": (
                    sorted(runtime_auth.capabilities) if runtime_auth is not None else []
                ),
                "worker_fp": worker_identity[0] if worker_identity is not None else "",
                "worker_pid": worker_identity[1] if worker_identity is not None else None,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return sha256(material).hexdigest()[:32]

    def _catalog_sync(self) -> dict[str, Any]:
        cfg = self._settings.config.load()
        plugins_out: list[dict[str, Any]] = []
        for plugin in discover_agent_plugins(cfg.workspace_path):
            if plugin.webui is None or not plugin.webui.views:
                continue
            state = plugin_webui_view_state(plugin, cfg.plugins.webui)
            fingerprint = str(state["fingerprint"])
            ready = self._runtime_ready(cfg, plugin.name, fingerprint)
            views = [
                {
                    **view,
                    "runtime_ready": ready if bool(view["runtime_declared"]) else False,
                }
                for view in cast(list[dict[str, Any]], state["views"])
            ]
            plugins_out.append({
                "plugin": plugin.name,
                "display_name": plugin.display_name,
                "description": plugin.description or "Agent Plugin",
                "version": plugin.version,
                "logo_url": plugin.logo,
                "brand_color": plugin.accent_color,
                "fingerprint": fingerprint,
                "authorized": bool(state["authorized"]),
                "fingerprint_changed": bool(state["fingerprint_changed"]),
                "runtime_ready": ready,
                "views": views,
            })
        return {"plugins": plugins_out}

    async def catalog_payload(self) -> dict[str, Any]:
        return await asyncio.to_thread(self._catalog_sync)

    def _load_document_sync(self, plugin_name: str, view_id: str) -> dict[str, Any]:
        cfg = self._settings.config.load()
        doc = load_authorized_agent_plugin_webui_document(
            cfg.workspace_path,
            cfg.plugins.webui,
            plugin_name=plugin_name,
            view_id=view_id,
        )
        return {
            "plugin": doc.plugin_name,
            "display_name": doc.display_name,
            "view": {
                "id": doc.view_id,
                "title": doc.view_title,
            },
            "fingerprint": doc.fingerprint,
            "authorization_epoch": self._authorization_epoch(cfg, doc),
            "html": doc.html,
            "runtime_declared": doc.declares_runtime_webui,
            "runtime_ready": self._runtime_ready(cfg, doc.plugin_name, doc.fingerprint),
        }

    async def dispatch_get(
        self,
        request: WsRequest,
        got: str,
        *,
        check_api_token: Any,
    ) -> Response | None:
        if got == PLUGIN_VIEWS_LIST_PATH:
            if not check_api_token(request):
                return http_error(401, "Unauthorized")
            payload = await self.catalog_payload()
            return http_json_response(payload, extra_headers=_SAFE_JSON_HEADERS)

        if PLUGIN_VIEW_REQUEST_RE.fullmatch(got) is not None:
            return http_error(405, "Plugin page requests require POST")

        doc_match = PLUGIN_VIEW_DOCUMENT_RE.fullmatch(got)
        if doc_match is not None:
            if not check_api_token(request):
                return http_error(401, "Unauthorized")
            plugin_name, view_id = doc_match.group(1), doc_match.group(2)
            try:
                payload = await asyncio.to_thread(self._load_document_sync, plugin_name, view_id)
            except PluginWebUIViewError as exc:
                return http_json_response(
                    {"error": exc.message, "code": exc.code},
                    status=exc.status,
                    extra_headers=_SAFE_JSON_HEADERS,
                )
            return http_json_response(payload, extra_headers=_SAFE_JSON_HEADERS)

        if got.startswith("/api/webui/plugin-views/"):
            if not check_api_token(request):
                return http_error(401, "Unauthorized")
            return http_json_response(
                {"error": "Invalid plugin page route.", "code": "invalid_route"},
                status=400,
                extra_headers=_SAFE_JSON_HEADERS,
            )
        return None

    async def mutate_authorization(self, payload: dict[str, Any]) -> MutationResult:
        raw_plugin = payload.get("plugin")
        raw_enabled = payload.get("enabled")
        raw_fingerprint = payload.get("fingerprint", "")
        raw_views = payload.get("views")
        if not isinstance(raw_plugin, str) or not raw_plugin.strip():
            return MutationResult.failure(400, "missing plugin name")
        if not isinstance(raw_enabled, bool):
            return MutationResult.failure(400, "enabled must be a boolean")
        if not isinstance(raw_fingerprint, str):
            return MutationResult.failure(400, "fingerprint must be a string")
        view_ids: list[str] | None = None
        if raw_views is not None:
            if not isinstance(raw_views, list) or not all(
                isinstance(item, str) for item in cast(list[object], raw_views)
            ):
                return MutationResult.failure(400, "views must be an array of view IDs")
            view_ids = cast(list[str], raw_views)

        plugin_name = raw_plugin.strip()
        if plugin_name.startswith("plugin-"):
            plugin_name = plugin_name.removeprefix("plugin-")

        def _apply(config_path: Path) -> dict[str, Any]:
            cfg = load_config(config_path)
            updated = update_agent_plugin_webui_authorization(
                cfg.workspace_path,
                cfg,
                plugin_name=plugin_name,
                enabled=raw_enabled,
                fingerprint=raw_fingerprint,
                view_ids=view_ids,
            )
            save_config(cfg, config_path)
            return updated

        try:
            updated = await asyncio.to_thread(self._settings.config.run_serialized, _apply)
        except PluginWebUIViewError as exc:
            return MutationResult.failure(exc.status, exc.message)
        return MutationResult.success(updated)

    def _verify_request_target_sync(
        self,
        plugin_name: str,
        view_id: str,
        authorization_epoch: str,
    ) -> tuple[str, Path]:
        cfg = self._settings.config.load()
        doc = load_authorized_agent_plugin_webui_document(
            cfg.workspace_path,
            cfg.plugins.webui,
            plugin_name=plugin_name,
            view_id=view_id,
        )
        runtime_auth = cfg.plugins.runtime.get(plugin_name)
        if runtime_auth is not None:
            if (
                not runtime_auth.enabled
                or runtime_auth.fingerprint.strip().lower() != doc.fingerprint
            ):
                raise PluginWebUIViewError(
                    "runtime_not_authorized",
                    "Plugin runtime authorization is disabled or outdated.",
                    status=403,
                )
            if "webui.request" not in runtime_auth.capabilities:
                raise PluginWebUIViewError(
                    "capability_not_authorized",
                    "Plugin runtime is not authorized for WebUI requests.",
                    status=403,
                )
        elif doc.declares_runtime_webui:
            raise PluginWebUIViewError(
                "runtime_not_authorized",
                "Plugin runtime is not authorized.",
                status=403,
            )

        current_epoch = self._authorization_epoch(cfg, doc)
        if not hmac.compare_digest(authorization_epoch, current_epoch):
            raise PluginWebUIViewError(
                "authorization_stale",
                "Plugin page authorization changed. Reload the page.",
                status=403,
            )
        return doc.fingerprint, cfg.workspace_path

    async def invoke_view_request(
        self,
        *,
        plugin_name: str,
        view_id: str,
        authorization_epoch: str,
        method: str,
        params: dict[str, Any],
    ) -> object:
        fingerprint, workspace = await asyncio.to_thread(
            self._verify_request_target_sync,
            plugin_name,
            view_id,
            authorization_epoch,
        )
        if self._runtime_extensions is None:
            raise WebUIExtensionRequestError(
                "runtime_unavailable",
                "Plugin runtime is not active.",
                status=503,
            )
        return await self._runtime_extensions.request_webui(
            plugin_name,
            view_id=view_id,
            expected_fingerprint=fingerprint,
            method=method,
            params=params,
            workspace=workspace,
        )

    async def handle_post(self, request: web.BaseRequest) -> web.Response:
        try:
            if request.method != "POST":
                raise web.HTTPMethodNotAllowed(request.method, ["POST"])
            if not (
                self._tokens.valid_api_token(bearer_token(request.headers))
                or trusted_proxy_peer(request.remote, request.headers, self._ws_config)
            ):
                raise web.HTTPUnauthorized()
            path = request.raw_path.split("?", 1)[0]
            match = PLUGIN_VIEW_REQUEST_RE.fullmatch(path)
            if match is None:
                raise web.HTTPNotFound()
            plugin_name, view_id = match.group(1), match.group(2)
            raw_body = await read_bounded_json_body(request, PLUGIN_VIEW_REQUEST_BODY_BYTES)
            decoded = cast(object, json.loads(raw_body))
            if not isinstance(decoded, dict):
                raise web.HTTPBadRequest(text="Request body must be a JSON object")
            body = cast(dict[object, object], decoded)
            if body.keys() - {"method", "params", "authorizationEpoch"}:
                raise web.HTTPBadRequest(text="Unexpected fields in WebUI request")
            raw_method = body.get("method")
            raw_params = body.get("params", {})
            raw_epoch = body.get("authorizationEpoch")
            if raw_params is None:
                raw_params = {}
            if (
                not isinstance(raw_method, str)
                or not isinstance(raw_params, dict)
                or not isinstance(raw_epoch, str)
                or not raw_epoch.strip()
            ):
                raise web.HTTPBadRequest(text="Invalid method, params, or authorizationEpoch shape")
            result = await self.invoke_view_request(
                plugin_name=plugin_name,
                view_id=view_id,
                authorization_epoch=raw_epoch.strip(),
                method=raw_method,
                params=cast(dict[str, Any], raw_params),
            )
            response = web.json_response({"ok": True, "result": result})
        except PluginWebUIViewError as exc:
            response = web.json_response(
                {"ok": False, "error": {"code": exc.code, "message": exc.message}},
                status=exc.status,
            )
        except WebUIExtensionRequestError as exc:
            error_obj: dict[str, Any] = {"code": exc.code, "message": exc.message}
            if exc.rpc_code is not None:
                error_obj["rpcCode"] = exc.rpc_code
            response = web.json_response(
                {"ok": False, "error": error_obj},
                status=exc.status,
            )
        except web.HTTPException as exc:
            response = web.json_response(
                {"ok": False, "error": {"code": "http_error", "message": exc.text or exc.reason}},
                status=exc.status,
            )
        except (ValueError, RecursionError, asyncio.IncompleteReadError):
            response = web.json_response(
                {"ok": False, "error": {"code": "invalid_request", "message": "Invalid JSON request"}},
                status=400,
            )
        except TimeoutError:
            response = web.json_response(
                {"ok": False, "error": {"code": "request_timeout", "message": "Request body read timed out"}},
                status=408,
            )
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.force_close()
        return response
