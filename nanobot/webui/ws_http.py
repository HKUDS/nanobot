"""HTTP API handler extracted from WebSocketChannel.

Handles all non-WebSocket HTTP routes: bootstrap, sessions, settings,
media, commands, sidebar state, static file serving, and token management.

Also houses shared HTTP utility functions used by both this module and
``websocket.py`` to avoid circular imports.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import mimetypes
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, ClassVar, Literal, Protocol, TypeGuard, TypeVar, cast
from urllib.parse import parse_qs, unquote, urlsplit, urlunsplit

from loguru import logger
from websockets.datastructures import Headers, MultipleValuesError
from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.command.application import builtin_command_palette
from nanobot.context_graph import ContextGraph
from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.security.workspace_access import WorkspaceScope, WorkspaceScopeError
from nanobot.session.display_history import HistoryReader
from nanobot.session.manager import SessionManager
from nanobot.session.session_handles import (
    SessionHandle,
    SessionHandleResolver,
)
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.network_address import local_url_authority
from nanobot.webui.automation_routes import WebUIAutomationRoutes
from nanobot.webui.channel_history import (
    ChannelHistoryMedia,
    ChannelHistoryPage,
    build_channel_prompt_index,
    build_channel_thread,
    channel_catalog_text,
    external_session_title,
    has_public_channel_history,
    read_channel_history,
)
from nanobot.webui.file_preview import (
    WebUIFilePreviewError,
    file_preview_availability_payload,
    file_preview_payload,
    file_reference_payload,
)
from nanobot.webui.gateway_tokens import GatewayTokenStore, token_response_payload
from nanobot.webui.http_utils import JSONResponseMetrics
from nanobot.webui.http_utils import accepts_gzip as _accepts_gzip
from nanobot.webui.http_utils import (
    case_insensitive_header as _case_insensitive_header,
)
from nanobot.webui.http_utils import (
    combined_list_header as _combined_list_header,
)
from nanobot.webui.http_utils import etag_matches as _etag_matches
from nanobot.webui.http_utils import (
    http_error as _http_error,
)
from nanobot.webui.http_utils import (
    http_json_response as _http_json_response,
)
from nanobot.webui.http_utils import (
    http_response as _http_response,
)
from nanobot.webui.http_utils import (
    is_local_browser_request as _is_local_browser_request,
)
from nanobot.webui.http_utils import is_loopback_host as _is_loopback_host
from nanobot.webui.http_utils import (
    is_trusted_proxy_authenticated_request as _is_trusted_proxy_authenticated_request,
)
from nanobot.webui.http_utils import (
    issue_route_secret_matches as _issue_route_secret_matches,
)
from nanobot.webui.http_utils import (
    normalize_config_path as _normalize_config_path,
)
from nanobot.webui.http_utils import (
    parse_query as _parse_query,
)
from nanobot.webui.http_utils import (
    parse_request_path as _parse_request_path,
)
from nanobot.webui.http_utils import (
    query_first as _query_first,
)
from nanobot.webui.http_utils import (
    safe_host_header as _safe_host_header,
)
from nanobot.webui.ingress_policy import WebUIIngressPolicy
from nanobot.webui.media_gateway import WebUIMediaGateway
from nanobot.webui.mobile_pairing import (
    DEVICE_ID_HEADER,
    DEVICE_SECRET_HEADER,
    MOBILE_DEVICES_PATH,
    MobileDeviceStore,
    MobilePairingError,
    build_candidate_urls,
)
from nanobot.webui.mutation import MutationResult
from nanobot.webui.recovery import RecoveryActionError
from nanobot.webui.session_automations import serialize_automation_jobs
from nanobot.webui.session_context import session_context_payload
from nanobot.webui.session_identity import (
    WEBUI_SESSION_STORAGE_PREFIX,
    channel_session_chat_id,
    channel_session_key,
    is_webui_session_key,
    session_catalog_key_patterns,
    webui_chat_id,
)
from nanobot.webui.session_list_index import (
    WEBUI_SESSION_INDEX_INTERNAL_FIELDS,
    indexed_workspace_scope,
    list_webui_sessions,
)
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.settings_contracts import query_first as _mutation_text
from nanobot.webui.sidebar_state import (
    WebUISidebarState,
    ensure_webui_archives_imported,
)
from nanobot.webui.skills_api import (
    SkillManagementError,
    delete_webui_skill,
    set_webui_skill_enabled,
    webui_skill_detail_payload,
    webui_skills_payload,
)
from nanobot.webui.skills_marketplace import (
    SkillsMarketplaceError,
    install_marketplace_skill,
    marketplace_skill_trends,
    search_marketplace_skills,
    trending_marketplace_skills,
)
from nanobot.webui.star_prompt import update_star_prompt
from nanobot.webui.title_context import WEBUI_TITLE_MAX_CHARS, normalize_webui_title
from nanobot.webui.transcript import (
    TranscriptReplayStats,
    build_webui_thread_response,
    build_webui_trace_detail_response,
    webui_transcript_revision,
)
from nanobot.webui.workspace_browser import browse_workspace_directories, workspace_locations
from nanobot.webui.workspaces import WebUIWorkspaceController

_SLOW_WEBUI_HTTP_LOG_MS = 1_000
_NO_STORE_HEADERS = [("Cache-Control", "no-store")]


def _quoted_etag(revision: str) -> str:
    return f'"{revision}"'


@dataclass(slots=True)
class _WebUIThreadDiagnostics:
    transcript: TranscriptReplayStats = field(default_factory=TranscriptReplayStats)
    response: JSONResponseMetrics = field(default_factory=JSONResponseMetrics)
    session_hash: str = ""
    build_ms: float = 0.0
    total_ms: float = 0.0
    event_loop_lag_ms: float = 0.0

_REMOTE_MUTATION_ACTIONS = frozenset({
    "discover", "pair_start", "pair_preview", "pair_finish", "pair_cancel",
    "pair_route", "inspect", "pick_file", "save", "rename",
    "connect", "disconnect", "remove", "fingerprint", "trust",
})
_AUTOMATION_MUTATION_ACTIONS = frozenset({
    "enable", "disable", "delete", "run", "update", "change_chat",
})
_RECOVERY_MUTATION_ACTIONS = frozenset({"continue", "dismiss"})
_STAR_PROMPT_MUTATION_ACTIONS: frozenset[Literal["claim", "dismiss"]] = frozenset({"claim", "dismiss"})
_MOBILE_DEVICE_MUTATION_ACTIONS = frozenset({
    "pair_start", "pair_cancel", "revoke", "delete", "rename", "enable_lan",
})


@dataclass(frozen=True, slots=True)
class _WebUIDirectMutation:
    http_path: str | None
    dispatch: Callable[[GatewayHTTPHandler, Any, Any, dict[str, Any], MutationParams], Awaitable[MutationResult]]

# Fix for #5190: On Windows, mimetypes.guess_type() reads the registry key
# HKEY_CLASSES_ROOT\.js\Content Type, which is commonly set to 'text/plain'
# because .js is associated with Windows Script Host rather than web JavaScript.
# That registry value overrides Python's built-in mapping and causes browsers to
# reject ES module scripts with:
#   Failed to load module script: Expected a JavaScript-or-Wasm module script
#   but the server responded with a MIME type of "text/plain".
# We explicitly register correct MIME types for common web static assets here
# (module-import time) so all callers of mimetypes.guess_type() in this process
# benefit, regardless of host registry configuration.
_MIME_FIXES: dict[str, str] = {
    ".js":    "application/javascript",
    ".mjs":   "application/javascript",
    ".css":   "text/css",
    ".html":  "text/html",
    ".json":  "application/json",
    ".svg":   "image/svg+xml",
    ".wasm":  "application/wasm",
}

for _ext, _ctype in _MIME_FIXES.items():
    mimetypes.add_type(_ctype, _ext, strict=True)


if TYPE_CHECKING:
    from nanobot.agent.subagent import SubagentService
    from nanobot.bus.queue import MessageBus
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.webui.settings_services import WebUISettingsServices

_API_KEY_RE = re.compile(r"^[A-Za-z0-9_:.-]{1,128}$")
_UUID_RE = re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")
_SESSION_PROMPTS_RE = re.compile(r"/api/sessions/([^/]+)/webui-thread/prompts")
_SESSION_TRACE_DETAIL_RE = re.compile(r"^/api/sessions/([^/]+)/webui-thread/trace-detail$")
_SESSION_WEBUI_THREAD_RE = re.compile(r"^/api/sessions/([^/]+)/webui-thread$")
_SESSION_CONTEXT_RE = re.compile(r"^/api/sessions/([^/]+)/context$")
_SESSION_FILE_PREVIEW_RE = re.compile(r"^/api/sessions/([^/]+)/file-preview$")
_SESSION_AUTOMATIONS_RE = re.compile(r"^/api/sessions/([^/]+)/automations$")
_SESSION_SUBAGENT_TRACE_DETAIL_RE = re.compile(
    r"^/api/sessions/([^/]+)/subagents/([^/]+)/webui-thread/trace-detail$"
)
_SESSION_SUBAGENT_THREAD_RE = re.compile(r"^/api/sessions/([^/]+)/subagents/([^/]+)/webui-thread$")
_SESSION_SUBAGENTS_RE = re.compile(r"^/api/sessions/([^/]+)/subagents$")
_SESSION_DELETE_RE = re.compile(r"^/api/sessions/([^/]+)/delete$")
_MEDIA_ROUTE_RE = re.compile(r"^/api/media/([A-Za-z0-9_-]+)/([A-Za-z0-9_-]+)$")
_SKILL_DETAIL_RE = re.compile(r"^/api/webui/skills/([^/]+)$")


def _decode_api_key(raw_key: str) -> str | None:
    key = unquote(raw_key)
    if _API_KEY_RE.match(key) is None:
        return None
    return key


def _decode_session_history_key(raw_key: str) -> str | None:
    if (compact := _decode_api_key(raw_key)) is not None:
        return compact
    # Decode one path segment exactly once. Channel addresses can include
    # characters such as `!`, `@`, `#`, and `/` that are not native WebUI IDs.
    try:
        key = unquote(raw_key, errors="strict")
    except UnicodeDecodeError:
        return None
    return key if external_session_title(key) is not None else None


def _default_model_name_from_config(config_path: Path | None = None) -> str | None:
    try:
        from nanobot.config.loader import load_config
        model = load_config(config_path).resolve_preset().model.strip()
        return model or None
    except Exception as e:
        logger.debug("bootstrap model_name could not load from config: {}", e)
        return None


def _resolve_bootstrap_model_name(
    runtime_name: Callable[[], str | None] | None,
    config_path: Path | None = None,
) -> str:
    if runtime_name is not None:
        try:
            raw = runtime_name()
        except Exception as e:
            logger.debug("bootstrap runtime model resolver failed: {}", e)
        else:
            if isinstance(raw, str):
                stripped = raw.strip()
                if stripped:
                    return stripped
    return _default_model_name_from_config(config_path) or ""


_ProjectionResult = TypeVar("_ProjectionResult", covariant=True)


class _HistoryProjection(Protocol[_ProjectionResult]):
    def __call__(self, request: WsRequest, key: str, /, *, history: HistoryReader) -> _ProjectionResult: ...


_ThreadCacheKey = tuple[str, str, bool, int, int]


@dataclass
class _PreparedThreadResponse:
    data: dict[str, Any]
    headers: list[tuple[str, str]]
    cache_key: _ThreadCacheKey | None = None


_DEFAULT_BUILD_WEBUI_THREAD_RESPONSE = build_webui_thread_response
_THREAD_CACHE_LOCK = threading.Lock()
_THREAD_CACHE_MAX_ENTRIES = 64
_THREAD_CACHE_MAX_BYTES = 16 * 1024 * 1024
_THREAD_ENCODED_CACHE: OrderedDict[_ThreadCacheKey, tuple[bytes, list[tuple[str, str]]]] = OrderedDict()
_thread_cache_bytes = 0


def _get_cached_thread_bytes(
    key: _ThreadCacheKey,
) -> tuple[bytes, list[tuple[str, str]]] | None:
    with _THREAD_CACHE_LOCK:
        entry = _THREAD_ENCODED_CACHE.get(key)
        if entry is not None:
            _THREAD_ENCODED_CACHE.move_to_end(key)
        return entry


def _put_cached_thread_bytes(
    key: _ThreadCacheKey,
    body: bytes,
    extra_headers: list[tuple[str, str]],
) -> None:
    global _thread_cache_bytes
    if len(body) > _THREAD_CACHE_MAX_BYTES // 4:
        return
    with _THREAD_CACHE_LOCK:
        existing = _THREAD_ENCODED_CACHE.pop(key, None)
        if existing is not None:
            _thread_cache_bytes -= len(existing[0])
        _THREAD_ENCODED_CACHE[key] = (body, extra_headers)
        _thread_cache_bytes += len(body)
        while (
            len(_THREAD_ENCODED_CACHE) > _THREAD_CACHE_MAX_ENTRIES
            or _thread_cache_bytes > _THREAD_CACHE_MAX_BYTES
        ):
            _, (evicted, _) = _THREAD_ENCODED_CACHE.popitem(last=False)
            _thread_cache_bytes -= len(evicted)


def _encode_thread_response(data: dict[str, Any], *, graph_references: bool, **kwargs: Any) -> Response:
    if graph_references:
        graphs: dict[str, object] = {}
        references: dict[int, tuple[str, ContextGraph]] = {}
        nodes: list[object] = []
        edges: list[object] = []
        node_ids: dict[int, int] = {}
        edge_ids: dict[int, int] = {}

        def index(value: object, values: list[object], ids: dict[int, int]) -> int:
            identity = id(value)
            if identity not in ids:
                ids[identity] = len(values)
                values.append(value)
            return ids[identity]

        def reference(graph: ContextGraph) -> str:
            identity = id(graph)
            if identity not in references:
                key = str(len(graphs))
                references[identity] = (key, graph)
                graphs[key] = {
                    "nodes": [index(node, nodes, node_ids) for node in graph["nodes"]],
                    "edges": [index(edge, edges, edge_ids) for edge in graph["edges"]],
                }
            return references[identity][0]

        for event in data.get("events", []):
            if "context_graph" in event:
                event["context_graph_ref"] = reference(event.pop("context_graph"))
            snapshot = event.get("context_snapshot")
            if isinstance(snapshot, dict) and "graph" in snapshot:
                snapshot = cast(dict[str, Any], snapshot)
                event["context_snapshot"] = {**snapshot, "graph_ref": reference(snapshot["graph"])}
                event["context_snapshot"].pop("graph")
        data["context_graphs"] = graphs
        data["context_graph_nodes"] = nodes
        data["context_graph_edges"] = edges
    return _http_json_response(data, **kwargs)


class GatewayHTTPHandler:
    """Handles all HTTP routes served alongside the WebSocket endpoint.

    Routes HTTP requests and delegates stateful work to explicit gateway
    services owned by the composition layer.
    """

    def __init__(
        self,
        *,
        config: WebSocketConfig,
        session_manager: SessionManager | None,
        static_dist_path: Path | None,
        runtime_model_name: Callable[[], str | None] | None,
        runtime_surface: str,
        runtime_capabilities_overrides: dict[str, Any] | None,
        bus: MessageBus,
        tokens: GatewayTokenStore,
        media: WebUIMediaGateway,
        ingress: WebUIIngressPolicy,
        workspaces: WebUIWorkspaceController,
        settings: WebUISettingsServices,
        skills_workspace_path: Path,
        disabled_skills: set[str] | None = None,
        automation_routes: WebUIAutomationRoutes,
        channel_feature_action: Callable[..., Any] | None = None,
        channel_runtime_status: Callable[[], dict[str, Any]] | None = None,
        mcp_runtime_snapshot: Callable[[], MCPRuntimeSnapshot] | None = None,
        mcp_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        mcp_apply_proxy: Callable[[str, str], None] | None = None,
        image_generation_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        skill_state_action: Callable[[set[str]], None] | None = None,
        request_gateway_stop: Callable[[], None] | None = None,
        recovery_action: (
            Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None
        ) = None,
        discard_session: Callable[[str], Awaitable[None]] | None = None,
        subagent_service: SubagentService | None = None,
        mobile_devices: MobileDeviceStore | None = None,
        close_device_connections: Callable[[str], Awaitable[None]] | None = None,
        log: Any = logger,
    ) -> None:
        self.config = config
        self.session_manager = session_manager
        self.sidebar_state = WebUISidebarState(session_manager.state if session_manager is not None else None)
        self.static_dist_path = static_dist_path
        self.runtime_model_name = runtime_model_name
        self.bus = bus
        self.tokens = tokens
        self.media = media
        self.ingress = ingress
        self.workspaces = workspaces
        self.settings = settings
        self._local_profiles = None
        from nanobot.webui.remote_instances import RemoteInstances

        self.remote_instances = RemoteInstances(
            settings.config.path.parent / "webui", local_gateway_id=tokens.instance_id,
        )
        self.mobile_devices = mobile_devices or MobileDeviceStore(settings.config.path.parent / "webui")
        self._close_device_connections = close_device_connections
        self.skills_workspace_path = skills_workspace_path
        self.disabled_skills: set[str] = (
            disabled_skills if disabled_skills is not None else set()
        )
        self.skill_state_action = skill_state_action
        self.recovery_action = recovery_action
        self.request_gateway_stop = request_gateway_stop
        self.discard_session = discard_session
        self.subagent_service = subagent_service
        self._skill_install_lock = asyncio.Lock()
        self.automation_routes = automation_routes
        self._log = log
        self._runtime_surface = runtime_surface
        self._channel_runtime_status = channel_runtime_status

        from nanobot.webui.settings_api import runtime_capabilities as _rc
        from nanobot.webui.settings_routes import WebUISettingsRouter

        self._capabilities = _rc(runtime_surface, runtime_capabilities_overrides or {})
        self.settings_routes = WebUISettingsRouter(
            settings=settings,
            bus=bus,
            logger=self._log,
            check_api_token=self.check_api_token,
            parse_query=_parse_query,
            json_response=_http_json_response,
            error_response=_http_error,
            runtime_surface=runtime_surface,
            runtime_capabilities=self._capabilities,
            channel_feature_action=channel_feature_action,
            channel_runtime_status=channel_runtime_status,
            mcp_runtime_snapshot=mcp_runtime_snapshot,
            mcp_reload=mcp_reload,
            mcp_apply_proxy=mcp_apply_proxy,
            image_generation_reload=image_generation_reload,
            mcp_oauth_redirect_uri=self._mcp_oauth_redirect_uri,
        )

    def gateway_identity(self, *, can_import_profile: bool = False) -> dict[str, object]:
        from nanobot.webui.client_contract import gateway_identity

        return gateway_identity(
            self.tokens.instance_id, can_stop_gateway=self.request_gateway_stop is not None,
            can_import_profile=can_import_profile,
        )

    def check_api_token(self, request: WsRequest) -> bool:
        if getattr(request, "_nanobot_trusted_proxy_authenticated", False):
            return True
        return self.tokens.check_api_token(request)


    async def dispatch(self, connection: Any, request: WsRequest) -> Any | None:
        """Route an HTTP request. Returns Response or None."""
        got, _ = _parse_request_path(request.path)
        started = time.perf_counter()
        response: Any | None = None
        setattr(
            request,
            "_nanobot_trusted_proxy_authenticated",
            _is_trusted_proxy_authenticated_request(connection, request.headers, self.config),
        )

        try:
            if self._is_webui_mutation_path(got):
                return _http_error(
                    405,
                    "WebUI mutations require an authenticated WebSocket",
                )
            with self.bus.admission.activity():
                response = await self._dispatch_resolved(connection, request, got)
            return response
        except RuntimeMaintenanceError:
            return _http_error(503, "Gateway update is being verified. Retry shortly.")
        finally:
            self._log_slow_http(got, response, started)

    async def dispatch_webui_mutation(
        self,
        connection: Any,
        action: str,
        payload: dict[str, Any],
    ) -> MutationResult:
        """Run an allowlisted action from the authenticated WebUI command router."""
        headers = getattr(getattr(connection, "request", None), "headers", None) or Headers()
        params = MutationParams(payload)
        try:
            # The operation outlives its socket; hold admission until the write ends.
            with self.bus.admission.activity():
                if action.startswith("settings."):
                    return await self.settings_routes.dispatch_mutation(connection, headers, action, params)
                if (direct := self._DIRECT_MUTATIONS.get(action)) is not None:
                    return await direct.dispatch(self, connection, headers, payload, params)
                kind, _, operation = action.partition(".")
                if kind == "profile_import" and operation in {"preview", "apply"}:
                    return await self._import_profile(connection, operation, payload)
                if kind == "remote" and operation in _REMOTE_MUTATION_ACTIONS:
                    return await self._mutate_remote_instances(connection, headers, operation, payload)
                if kind == "mobile_devices" and operation in _MOBILE_DEVICE_MUTATION_ACTIONS:
                    return await self._mutate_mobile_devices(operation, payload)
                if kind == "automation" and operation in _AUTOMATION_MUTATION_ACTIONS:
                    return await self.automation_routes.mutate(params, operation.replace("_", "-"))
                if kind == "recovery" and operation in _RECOVERY_MUTATION_ACTIONS:
                    return await self._mutate_recovery(operation, payload)
                if kind == "star_prompt" and operation in _STAR_PROMPT_MUTATION_ACTIONS:
                    return await self._mutate_star_prompt(operation)
        except RuntimeMaintenanceError:
            return MutationResult.failure(503, "Gateway update is being verified. Retry shortly.")
        return MutationResult.failure(404, "unknown WebUI mutation action")

    def allow_profile_import(self, connection: Any, headers: Headers | None = None) -> bool:
        from nanobot.installation_receipt import is_desktop_install

        if headers is None:
            headers = getattr(getattr(connection, "request", None), "headers", None) or Headers()
        return (
            self.session_manager is not None
            and any(token.startswith("nanobot-window/") for token in _case_insensitive_header(headers, "User-Agent").split())
            and self._allow_local_access(connection, headers)
            and not _is_trusted_proxy_authenticated_request(connection, headers, self.config)
            and is_desktop_install()
        )

    async def _import_profile(self, connection: Any, operation: str, payload: dict[str, Any]) -> MutationResult:
        if not self.allow_profile_import(connection) or self.session_manager is None:
            return MutationResult.failure(403, "access_denied")
        from nanobot.webui.profile_import import LocalProfiles

        if self._local_profiles is None:
            self._local_profiles = LocalProfiles(self.session_manager, self.settings.config)
        try:
            result = await self._local_profiles.request(operation, payload)
            if result.get("models") and self.settings.refresh_runtime_config:
                self.settings.refresh_runtime_config()
            return MutationResult.success(result)
        except Exception:
            # Files and config validation errors can contain private paths and credentials.
            return MutationResult.failure(409, "profile_import_failed")

    def _is_webui_mutation_path(self, path: str) -> bool:
        if path.startswith("/api/remote-instances/"):
            return True
        if self.settings_routes.is_mutation_path(path):
            return True
        if _SESSION_DELETE_RE.match(path):
            return True
        return path in self._STATIC_MUTATION_PATHS

    async def _dispatch_resolved(
        self,
        connection: Any,
        request: WsRequest,
        got: str,
    ) -> Any | None:
        if got == "/api/settings/background-style":
            if not self.check_api_token(request):
                return _http_error(401, "Unauthorized")
            from nanobot.webui.background import load_background_style

            directory = self.settings.config.path.parent / "webui"
            style = await asyncio.to_thread(load_background_style, directory)
            return _http_json_response(
                style, extra_headers=_NO_STORE_HEADERS,
            )
        if got == "/api/settings/background":
            if not self.check_api_token(request):
                return _http_error(401, "Unauthorized")
            path = self.settings.config.path.parent / "webui" / "background.png"
            try:
                body = await asyncio.to_thread(path.read_bytes)
            except FileNotFoundError:
                return _http_error(404, "Background not found")
            return _http_response(body, content_type="image/png", extra_headers=[
                ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"),
            ])
        if got == "/api/remote-instances":
            return await self._read_remote_instances(connection, request)
        if got == MOBILE_DEVICES_PATH:
            return await self._read_mobile_devices(request)
        if got == "/api/webui/local-document":
            if not self._allow_local_access(connection, request.headers):
                return _http_error(403, "Local access required")
            secret = self.config.token_issue_secret.strip() or self.config.token.strip()
            try:
                authorized = bool(secret) and _issue_route_secret_matches(request.headers, secret)
            except (MultipleValuesError, TypeError):  # Duplicate or non-ASCII credentials.
                authorized = False
            if not authorized:
                return _http_error(401, "Unauthorized")
            ticket = _case_insensitive_header(request.headers, "X-Nanobot-Document")
            path = await asyncio.to_thread(self.media.resolve_document, ticket, self._media_scope_for_session)
            if path is None:
                return _http_error(404, "Document unavailable")
            return _http_json_response({"path": str(path)}, extra_headers=_NO_STORE_HEADERS)
        if self.config.token_issue_path:
            issue_expected = _normalize_config_path(self.config.token_issue_path)
            if got == issue_expected:
                return self._handle_token_issue(connection, request)

        if got == "/webui/bootstrap":
            return await self._handle_bootstrap(connection, request)
        if got == "/webui/terminal":
            return await self._handle_bootstrap(connection, request, terminal_probe=True)

        response = await self.settings_routes.dispatch(connection, request, got)
        if response is not None:
            return response

        response = await self._dispatch_session_routes(request, got)
        if response is not None:
            return response

        response = await self._dispatch_media_routes(request, got)
        if response is not None:
            return response

        response = await self.automation_routes.dispatch_read(request, got, self.check_api_token)
        if response is not None:
            return response

        response = await self._dispatch_misc_routes(request, got)
        if response is not None:
            return response

        # API 404 (never serve SPA for /api/ routes)
        if got.startswith("/api/"):
            return _http_error(404, "API route not found")

        if self.static_dist_path is not None:
            response = await asyncio.to_thread(
                self._serve_static,
                got,
                accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
                if_none_match=_case_insensitive_header(request.headers, "If-None-Match"),
            )
            if response is not None:
                return response

        return connection.respond(404, "Not Found")

    def _allow_local_access(self, connection: Any, headers: Any) -> bool:
        # A public/reverse-proxied WebUI must not gain local desktop or SSH access.
        if not (_is_loopback_host(self.config.host)
                and _is_local_browser_request(connection, headers)):
            return False
        try:
            origin = headers.get("Origin", "")
            return isinstance(origin, str) and (
                not origin or _is_loopback_host(urlsplit(origin).hostname or "")
            )
        except (MultipleValuesError, ValueError):
            return False

    async def _read_remote_instances(self, connection: Any, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        if not self._allow_local_access(connection, request.headers):
            return _http_error(403, "remote_connections_local_only")
        parsed = urlsplit(request.path)
        try:
            if parsed.fragment or len(parsed.query) > 4096:
                raise ValueError
            query = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True, max_num_fields=20)
            if query.keys() - {"check"} or any(
                _UUID_RE.fullmatch(key) is None for key in query.get("check", [])
            ):
                raise ValueError
        except ValueError:
            return _http_error(400, "invalid_health_check")
        check = {key.lower() for key in query.get("check", [])}
        try:
            result = await self.remote_instances.health(check) if check else self.remote_instances.snapshot()
        except OSError:
            return _http_error(500, "local_io_error")
        return _http_json_response(result, extra_headers=_NO_STORE_HEADERS)

    async def _mutate_remote_instances(
        self, connection: Any, headers: Any, action: str, payload: dict[str, Any],
    ) -> MutationResult:
        from pydantic import ValidationError

        from nanobot.webui.remote_ssh import RemoteError

        if not self._allow_local_access(connection, headers):
            return MutationResult.failure(403, "remote_connections_local_only")
        try:
            return MutationResult.success(await self.remote_instances.action(action, payload))
        except RemoteError as exc:
            return MutationResult.failure(400, str(exc))
        except ValidationError:
            return MutationResult.failure(400, "invalid_profile")
        except OSError:
            return MutationResult.failure(500, "local_io_error")

    def _mobile_gateway_scheme(self) -> str:
        return "https" if self.config.ssl_certfile.strip() else "http"

    def _mobile_devices_payload(self) -> dict[str, Any]:
        import socket

        devices, pending_pairs = self.mobile_devices.snapshot()
        urls = build_candidate_urls(
            listening_host=self.config.host,
            port=self.config.port,
            scheme=self._mobile_gateway_scheme(),
            public_ws_url=self.config.public_ws_url,
        )
        lan_reachable = not _is_loopback_host(self.config.host) or bool(self.config.public_ws_url.strip())
        return {
            "devices": devices,
            "pending_pairs": pending_pairs,
            "lan_urls": urls,
            "listening_host": self.config.host,
            "listening_port": self.config.port,
            "lan_reachable": lan_reachable,
            "gateway_id": self.tokens.instance_id,
            "gateway_name": socket.gethostname() or "nanobot",
        }

    async def _read_mobile_devices(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        try:
            payload = await asyncio.to_thread(self._mobile_devices_payload)
        except OSError:
            return _http_error(500, "local_io_error")
        return _http_json_response(payload, extra_headers=_NO_STORE_HEADERS)

    async def _mutate_mobile_devices(self, action: str, payload: dict[str, Any]) -> MutationResult:
        try:
            if action == "pair_start":
                label = str(payload.get("label", "")) if payload.get("label") is not None else ""
                raw_ttl = payload.get("ttl_s", 300)
                ttl_s = int(raw_ttl) if isinstance(raw_ttl, (int, float)) else 300
                raw_hosts = payload.get("override_hosts")
                override_hosts = (
                    [str(h) for h in raw_hosts if isinstance(h, str) and h.strip()]
                    if isinstance(raw_hosts, list)
                    else None
                )
                result = await asyncio.to_thread(
                    self.mobile_devices.start_pair,
                    label=label,
                    ttl_s=ttl_s,
                    listening_host=self.config.host,
                    port=self.config.port,
                    scheme=self._mobile_gateway_scheme(),
                    public_ws_url=self.config.public_ws_url,
                    override_hosts=override_hosts,
                    gateway_id=self.tokens.instance_id,
                )
                return MutationResult.success(dict(result))
            if action == "pair_cancel":
                removed = await asyncio.to_thread(
                    self.mobile_devices.cancel_pair, str(payload.get("pair_id", "")),
                )
                return MutationResult.success({"cancelled": removed})
            if action == "revoke":
                device_id = str(payload.get("device_id", "")).strip()
                device = await asyncio.to_thread(self.mobile_devices.revoke_device, device_id)
                self.tokens.revoke_device_tokens(device_id)
                if self._close_device_connections is not None:
                    await self._close_device_connections(device_id)
                return MutationResult.success({"device": device})
            if action == "delete":
                device_id = str(payload.get("device_id", "")).strip()
                removed = await asyncio.to_thread(self.mobile_devices.delete_device, device_id)
                self.tokens.revoke_device_tokens(device_id)
                if self._close_device_connections is not None:
                    await self._close_device_connections(device_id)
                return MutationResult.success({"deleted": removed})
            if action == "rename":
                device_id = str(payload.get("device_id", "")).strip()
                name = str(payload.get("name", ""))
                device = await asyncio.to_thread(self.mobile_devices.rename_device, device_id, name)
                return MutationResult.success({"device": device})
            if action == "enable_lan":
                changed = await asyncio.to_thread(self._enable_lan_listener)
                if changed and self.settings.apply_state is not None:
                    self.settings.apply_state.component("channels.websocket.host", pending=True)
                return MutationResult.success({
                    "changed": changed,
                    "requires_restart": changed and _is_loopback_host(self.config.host),
                    **await asyncio.to_thread(self._mobile_devices_payload),
                })
        except MobilePairingError as exc:
            return MutationResult.failure(exc.status, exc.code)
        except OSError:
            return MutationResult.failure(500, "local_io_error")
        return MutationResult.failure(404, "unknown_mobile_action")

    def _enable_lan_listener(self) -> bool:
        from nanobot.channels.websocket.runtime import WebSocketConfig

        def _mutate(cfg: Any) -> bool:
            current: Any = getattr(cfg.channels, "websocket", None) or {}
            model = WebSocketConfig.model_validate(current)
            if not _is_loopback_host(model.host):
                return False
            dumped = model.model_dump(by_alias=True, exclude_none=True)
            dumped["host"] = "0.0.0.0"
            dumped["enabled"] = True
            setattr(cfg.channels, "websocket", dumped)
            return True

        return self.settings.config.update(_mutate)

    def _log_slow_http(self, path: str, response: Any | None, started: float) -> None:
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        if elapsed_ms < _SLOW_WEBUI_HTTP_LOG_MS:
            return
        if not (path.startswith("/api/") or path == "/webui/bootstrap"):
            return
        if path.endswith("/webui-thread"):
            return
        status = getattr(response, "status_code", None)
        self._log.warning(
            "slow webui http route path={} status={} duration_ms={}",
            path,
            status if status is not None else "none",
            elapsed_ms,
        )


    def _handle_token_issue(self, connection: Any, request: Any) -> Any:
        secret = self.config.token_issue_secret.strip() or self.config.token.strip()
        if secret:
            if not _issue_route_secret_matches(request.headers, secret):
                return connection.respond(401, "Unauthorized")
        else:
            self._log.warning(
                "token_issue_path is set but token_issue_secret is empty; "
                "any client can obtain connection tokens — set token_issue_secret for production."
            )
        if not self.tokens.can_issue():
            self._log.error(
                "too many outstanding issued tokens ({}), rejecting issuance",
                len(self.tokens.issued_tokens),
            )
            return _http_json_response(
                {"error": "too many outstanding tokens"},
                status=429,
                extra_headers=_NO_STORE_HEADERS,
            )
        token_value = self.tokens.issue_token(self.config.token_ttl_s)
        return _http_json_response(
            token_response_payload(token_value, self.config.token_ttl_s),
            extra_headers=_NO_STORE_HEADERS,
        )


    async def _handle_bootstrap(
        self, connection: Any, request: Any, *, terminal_probe: bool = False,
    ) -> Response:
        secret = self.config.token_issue_secret.strip() or self.config.token.strip()
        is_local_browser = _is_local_browser_request(connection, request.headers)
        is_proxy_authenticated = _is_trusted_proxy_authenticated_request(
            connection,
            request.headers,
            self.config,
        )
        authenticated_device_id: str | None = None
        if not is_proxy_authenticated:
            device_id = _case_insensitive_header(request.headers, DEVICE_ID_HEADER)
            device_secret = _case_insensitive_header(request.headers, DEVICE_SECRET_HEADER)
            if device_id or device_secret:
                verdict = await asyncio.to_thread(
                    self.mobile_devices.verify_device, device_id, device_secret,
                )
                if verdict == "revoked":
                    return _http_json_response(
                        {"error": "device_revoked"},
                        status=401,
                        extra_headers=_NO_STORE_HEADERS,
                    )
                if verdict != "ok":
                    return _http_error(401, "Unauthorized")
                authenticated_device_id = device_id
            elif secret:
                if not _issue_route_secret_matches(request.headers, secret):
                    return _http_error(401, "Unauthorized")
            elif not is_local_browser:
                return _http_error(403, "bootstrap is localhost-only")

        if terminal_probe:
            # Capability probing does not allocate credentials or acquire client leases.
            return _http_json_response(self.gateway_identity(), extra_headers=_NO_STORE_HEADERS)

        terminal = self.gateway_identity(can_import_profile=self.allow_profile_import(connection, request.headers))
        if is_proxy_authenticated:
            model_name = await asyncio.to_thread(
                _resolve_bootstrap_model_name,
                self.runtime_model_name,
                self.settings.config.path,
            )
            payload = {
                "ws_path": _normalize_config_path(self.config.path),
                "ws_url": self._bootstrap_ws_url(request.headers),
                "limits": self.ingress.bootstrap_limits(
                    max_frame_bytes=self.config.max_message_bytes,
                ),
                "model_name": model_name,
                "runtime_surface": self._runtime_surface,
                "runtime_capabilities": self._capabilities,
                "terminal": terminal,
            }
            return _http_json_response(payload, extra_headers=_NO_STORE_HEADERS)

        api_token_allowed = bool(secret) or is_local_browser or authenticated_device_id is not None
        if not self.tokens.can_issue(include_api_token=api_token_allowed):
            return _http_response(
                json.dumps({"error": "too many outstanding tokens"}).encode("utf-8"),
                status=429,
                content_type="application/json; charset=utf-8",
                extra_headers=_NO_STORE_HEADERS,
            )
        token = self.tokens.issue_token(
            self.config.token_ttl_s, audience="webui", device_id=authenticated_device_id,
        )
        api_token = (
            self.tokens.issue_api_token(self.config.token_ttl_s, device_id=authenticated_device_id)
            if api_token_allowed
            else None
        )

        ws_url = self._bootstrap_ws_url(request.headers)
        expected_path = _normalize_config_path(self.config.path)
        model_name = await asyncio.to_thread(
            _resolve_bootstrap_model_name,
            self.runtime_model_name,
            self.settings.config.path,
        )
        payload = {
            "token": token,
            "terminal": terminal,
            "ws_path": expected_path,
            "ws_url": ws_url,
            "expires_in": self.config.token_ttl_s,
            "limits": self.ingress.bootstrap_limits(
                max_frame_bytes=self.config.max_message_bytes,
            ),
            "model_name": model_name,
            "runtime_surface": self._runtime_surface,
            "runtime_capabilities": self._capabilities,
        }
        if api_token is not None:
            payload["api_token"] = api_token
        return _http_json_response(payload, extra_headers=_NO_STORE_HEADERS)

    def _bootstrap_ws_url(self, headers: Any) -> str:
        if self.config.public_ws_url:
            return self.config.public_ws_url
        host = _safe_host_header(_case_insensitive_header(headers, "Host"))
        if not host:
            host = local_url_authority(self.config.host, self.config.port)
        proto = _case_insensitive_header(headers, "X-Forwarded-Proto")
        proto = proto.split(",", 1)[0].strip().lower()
        secure = proto in {"https", "wss"} or bool(self.config.ssl_certfile.strip())
        scheme = "wss" if secure else "ws"
        expected_path = _normalize_config_path(self.config.path)
        return f"{scheme}://{host}{expected_path}"

    def _mcp_oauth_redirect_uri(self, headers: Any) -> str:
        from nanobot.agent.tools.mcp_oauth_contract import MCP_OAUTH_CALLBACK_PATH

        public_ws_url = urlsplit(self._bootstrap_ws_url(headers))
        scheme = "https" if public_ws_url.scheme == "wss" else "http"
        return urlunsplit((scheme, public_ws_url.netloc, MCP_OAUTH_CALLBACK_PATH, "", ""))


    def _is_private_session(self, key: str) -> bool:
        return self.session_manager is not None and self.session_manager.is_private(key) is True

    def _authorize_websocket_session(
        self, request: WsRequest, raw_key: str, *, allow_channel_history: bool = False,
    ) -> str | Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        decoded_key = _decode_session_history_key(raw_key) if allow_channel_history else _decode_api_key(raw_key)
        if decoded_key is None:
            return _http_error(400, "invalid session key")
        if not _is_websocket_channel_session_key(decoded_key) and not (
            allow_channel_history and external_session_title(decoded_key) is not None
        ):
            return _http_error(404, "session not found")
        if self._is_private_session(decoded_key):
            return _http_error(404, "session not found")
        return decoded_key

    async def _dispatch_session_routes(self, request: WsRequest, got: str) -> Response | None:
        m = _SESSION_PROMPTS_RE.fullmatch(got)
        if m:
            return await self._project_session_history(
                request, m.group(1), self._handle_prompt_index_get, channel="prompts",
            )

        m = _SESSION_TRACE_DETAIL_RE.match(got)
        if m:
            return await self._project_session_history(request, m.group(1), self._handle_webui_trace_detail_get)

        m = _SESSION_WEBUI_THREAD_RE.match(got)
        if m:
            return await self._handle_webui_thread_get_async(request, m.group(1))

        m = _SESSION_CONTEXT_RE.match(got)
        if m:
            return await self._handle_session_context_get(request, m.group(1))

        m = _SESSION_FILE_PREVIEW_RE.match(got)
        if m:
            return await asyncio.to_thread(self._handle_file_preview, request, m.group(1))

        m = _SESSION_AUTOMATIONS_RE.match(got)
        if m:
            return await asyncio.to_thread(self._handle_session_automations, request, m.group(1))

        m = _SESSION_SUBAGENT_TRACE_DETAIL_RE.fullmatch(got)
        if m:
            return await self._handle_subagent_trace_detail_get(request, m.group(1), m.group(2))

        m = _SESSION_SUBAGENT_THREAD_RE.fullmatch(got)
        if m:
            return await self._handle_subagent_thread_get(request, m.group(1), m.group(2))

        m = _SESSION_SUBAGENTS_RE.match(got)
        if m:
            return await self._handle_session_subagents_get(request, m.group(1))

        return None

    async def _mutate_recovery(self, action: str, payload: dict[str, Any]) -> MutationResult:
        if self.recovery_action is None:
            return MutationResult.failure(503, "WebUI recovery is unavailable")
        try:
            result = await self.recovery_action(action, payload)
        except RecoveryActionError as exc:
            return MutationResult.failure(exc.status, str(exc))
        return MutationResult.success(result)

    async def _handle_session_context_get(self, request: WsRequest, key: str) -> Response:
        decoded_key = self._authorize_websocket_session(request, key)
        if isinstance(decoded_key, Response):
            return decoded_key
        if self.session_manager is None:
            return _http_error(503, "session manager unavailable")
        session = await asyncio.to_thread(
            self.session_manager.read_session_snapshot,
            decoded_key,
        )
        if session is None:
            return _http_error(404, "session not found")
        return _http_json_response(await asyncio.to_thread(session_context_payload, session))

    async def _handle_sessions_archive(self, payload: dict[str, Any]) -> MutationResult:
        keys, archived = payload.get("keys"), payload.get("archived")
        if not isinstance(archived, bool):
            return MutationResult.failure(400, "archived must be a boolean")
        if not _is_archive_key_list(keys):
            return MutationResult.failure(400, "keys must be an array of conversation keys")
        manager = self.session_manager
        if manager is None:
            return MutationResult.failure(503, "session manager unavailable")
        if any(self._is_private_session(key) for key in keys):
            return MutationResult.failure(404, "session not found")
        channel_keys = {key for key in keys if not is_webui_session_key(key)}
        if channel_keys and not await manager.state.query_metadata(lambda rows: channel_keys.issubset(
            row["key"] for row in rows if manager.types.public_history(row["metadata"])
        ), keys=list(channel_keys)):
            return MutationResult.failure(404, "session not found")
        await ensure_webui_archives_imported(manager.state)
        await manager.state.set_archived(keys, archived)
        return MutationResult.success({"ok": True})

    async def _handle_sessions_list(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        if self.session_manager is None:
            return _http_error(503, "session manager unavailable")
        query_params = parse_qs(urlsplit(request.path).query, keep_blank_values=True)
        if query_params.get("view") == ["workbench-keys"]:
            # Capture drafts first: accepting their first message moves them into the store.
            keys = self.workspaces.staged_chat_keys()
            keys.update(await self.session_manager.state.webui_history_keys(WEBUI_SESSION_STORAGE_PREFIX))
            return _http_json_response({"keys": sorted(keys)}, extra_headers=_NO_STORE_HEADERS)
        values = query_params.get("archived")
        if values is not None and values not in (["true"], ["false"]):
            return _http_error(400, "archived must be true or false")
        archived = None if values is None else values == ["true"]
        await ensure_webui_archives_imported(self.session_manager.state)
        accept_encoding = _combined_list_header(request.headers, "Accept-Encoding")

        resolver = SessionHandleResolver(self.session_manager)
        # Snapshot on the gateway loop, before the catalog is rendered on a storage worker.
        runtimes = self._channel_runtime_status() if self._channel_runtime_status else {}
        enabled_platforms = {row["owner"] for row in runtimes.values() if row.get("enabled")}

        def render(handles: dict[str, SessionHandle], stored: list[dict[str, Any]]) -> Response:
            return _http_json_response(self._sessions_list_payload(handles, stored, enabled_platforms), accept_encoding=accept_encoding)

        def snapshot(stored: list[dict[str, Any]], headers: list[dict[str, Any]]) -> Response | None:
            handles = resolver.handles_from_metadata(stored, headers=headers)
            return render(handles, stored) if handles is not None else None

        state = self.session_manager.state
        patterns = await asyncio.to_thread(session_catalog_key_patterns)
        response = await state.query_webui_catalog(snapshot, archived=archived, key_patterns=patterns)
        if response is not None:
            return response
        handles = await resolver.alist_all_by_key()
        return await state.query_metadata(lambda stored: render(handles, stored), archived=archived, key_patterns=patterns)

    def _sessions_list_payload(
        self,
        handles: dict[str, SessionHandle],
        stored_sessions: list[dict[str, Any]],
        enabled_platforms: set[str],
    ) -> dict[str, Any]:
        assert self.session_manager is not None
        from nanobot.session.webui_turns import latest_live_websocket_turn

        sessions = list_webui_sessions(self.session_manager, stored_sessions)
        cleaned: list[dict[str, Any]] = []
        default_scope: WorkspaceScope | None = None
        channel_scope: WorkspaceScope | None = None
        scopes: dict[str, WorkspaceScope] = {}
        for s in sessions:
            key = s.get("key")
            if not isinstance(key, str):
                continue
            native = is_webui_session_key(key)
            channel_title = None if native else external_session_title(key)
            if not native and channel_title is None:
                continue
            row = {
                k: v
                for k, v in s.items()
                if k != "path" and k not in WEBUI_SESSION_INDEX_INTERNAL_FIELDS
            }
            if channel_title is not None:
                chat_id = channel_session_chat_id(key)
                assert chat_id is not None
                row["kind"] = "channel"
                row["channel_platform_enabled"] = key.partition(":")[0].partition(".")[0] in enabled_platforms
                row["chat_id"] = chat_id
                preview = channel_catalog_text(row["preview"], key, chat_id)
                row["preview"] = preview
                title = channel_catalog_text(row["title"], key, chat_id)
                row["title"] = channel_title
                for label in (title, preview):
                    if not label or label == channel_title:
                        continue
                    if len(label) > WEBUI_TITLE_MAX_CHARS:
                        label = label[: WEBUI_TITLE_MAX_CHARS - 1].rstrip() + "…"
                    if safe_title := normalize_webui_title(label):
                        row["title"] = safe_title
                        break
                if channel_scope is None:
                    channel_scope = self.workspaces.gateway_default_scope()
                scope = channel_scope
            else:
                chat_id = key.split(":", 1)[1]
                if default_scope is None:
                    default_scope = self.workspaces.default_scope()
                scope_present, raw_scope = indexed_workspace_scope(s)
                if scope_present:
                    scope_key = json.dumps(raw_scope, ensure_ascii=False, sort_keys=True)
                    scope = scopes.get(scope_key)
                    if scope is None:
                        scope = self.workspaces.scope_for_indexed_metadata(
                            raw_scope, scope_present=True, default_scope=default_scope,
                        )
                        scopes[scope_key] = scope
                else:
                    scope = default_scope
            turn = latest_live_websocket_turn(chat_id)
            if turn is not None:
                row["run_started_at"] = turn[0]
            row["workspace_scope"] = scope.payload()
            row["project_locked"] = True
            handle = handles.get(key)
            if handle is not None:
                row["handle"] = handle.public_payload()
            parent_key = row.get("parent_session_key")
            if isinstance(parent_key, str) and (parent_handle := handles.get(parent_key)) is not None:
                row["parent_handle"] = parent_handle.name
            cleaned.append(row)
        return {"sessions": cleaned}

    def _read_session_messages(self, key: str) -> list[dict[str, Any]] | None:
        if self.session_manager is None:
            return None
        session_data = self.session_manager.read_session_file(key)
        raw_messages = session_data.get("messages") if isinstance(session_data, dict) else None
        if not isinstance(raw_messages, list):
            return None
        return [
            cast(dict[str, Any], message)
            for message in cast(list[Any], raw_messages)
            if isinstance(message, dict)
        ]

    def _read_session_version(self, key: str) -> tuple[str, int] | None:
        return self.session_manager.read_session_version(key) if self.session_manager is not None else None

    async def _project_session_history(
        self, request: WsRequest, key: str, project: _HistoryProjection[_ProjectionResult],
        *, channel: Literal["thread", "prompts"] | None = None,
        authorized_key: str | None = None,
    ) -> _ProjectionResult | Response:
        if authorized_key is not None:
            decoded: str | Response = authorized_key
        else:
            decoded = self._authorize_websocket_session(request, key, allow_channel_history=channel is not None)
            if isinstance(decoded, Response):
                return decoded
        if channel is not None and (alias := channel_session_chat_id(decoded)) is not None:
            return await shield_and_drain(asyncio.to_thread(
                self._handle_channel_history_get, request, decoded, alias, channel,
            ))
        if self.session_manager is None:
            return _http_error(503, "session manager unavailable")
        return await self.session_manager.state.project_history(
            decoded, lambda history: project(request, decoded, history=history),
        )

    def _handle_channel_history_get(
        self, request: WsRequest, key: str, chat_id: str, kind: Literal["thread", "prompts"],
    ) -> Response:
        from nanobot.session.webui_turns import latest_live_websocket_turn

        if self.session_manager is None:
            return _http_error(503, "session manager unavailable")
        query = _parse_query(request.path)
        if_none_match = _case_insensitive_header(request.headers, "If-None-Match")
        variant: dict[str, Any] = {"kind": kind, "gateway_instance": self.tokens.instance_id}
        if kind == "thread":
            try:
                page = ChannelHistoryPage.from_query(
                    _query_first(query, "limit"), _query_first(query, "before"),
                    _query_first(query, "after"), _query_first(query, "direction"),
                )
            except ValueError as exc:
                return _http_error(400, str(exc))
            scope = self.workspaces.gateway_default_scope().payload()
            media = ChannelHistoryMedia(self.media, chat_id, self.workspaces.restricted_default_scope())
            started_at, active_turn_id = latest_live_websocket_turn(chat_id) or (None, None)
            variant.update(
                page=(page.limit, page.before, page.after), workspace_scope=scope,
                active_turn_id=active_turn_id, started_at=started_at,
            )

            def project(generation: str, messages: Iterator[tuple[int, dict[str, Any]]]) -> dict[str, Any]:
                data = build_channel_thread(
                    key, chat_id, generation, messages, page=page, media=media,
                    active_turn_id=active_turn_id, running=started_at is not None,
                )
                data["workspace_scope"] = scope
                return data
        else:
            def project(generation: str, messages: Iterator[tuple[int, dict[str, Any]]]) -> dict[str, Any]:
                return build_channel_prompt_index(key, chat_id, generation, messages)

        result = read_channel_history(
            self.session_manager, key, variant=variant, project=project,
            not_modified=lambda revision: _etag_matches(if_none_match, _quoted_etag(revision)),
        )
        if result is None:
            return _http_error(404, "session not found")
        headers = [*_NO_STORE_HEADERS, ("ETag", _quoted_etag(result.revision))]
        if result.data is None:
            return _http_response(b"", status=304, extra_headers=headers)
        result.data["revision"] = result.revision
        return _http_json_response(
            result.data, accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            extra_headers=headers,
        )

    def _handle_prompt_index_get(self, request: WsRequest, decoded_key: str, *, history: HistoryReader) -> Response:
        from nanobot.webui.transcript import prompt_index_response, prompt_index_revision

        revision = prompt_index_revision(decoded_key, self._read_session_version(decoded_key), history=history)
        etag = _quoted_etag(revision) if revision else None
        if etag and _etag_matches(_case_insensitive_header(request.headers, "If-None-Match"), etag):
            return _http_response(b"", status=304, extra_headers=[*_NO_STORE_HEADERS, ("ETag", etag)])
        query = _parse_query(request.path)
        data = prompt_index_response(
            decoded_key, _query_first(query, "since"), history=history,
            session_messages_loader=lambda: self._read_session_messages(decoded_key),
            session_version_loader=lambda: self._read_session_version(decoded_key),
        )
        headers = list(_NO_STORE_HEADERS)
        response_revision = data.get("revision")
        if response_revision:
            headers.append(("ETag", _quoted_etag(response_revision)))
        return _http_json_response(
            dict(data),
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            extra_headers=headers,
        )

    async def _handle_webui_thread_get_async(
        self,
        request: WsRequest,
        key: str,
        *,
        authorized_key: str | None = None,
    ) -> Response:
        diagnostics = _WebUIThreadDiagnostics()
        loop = asyncio.get_running_loop()
        expected_sample_at = loop.time() + 0.05
        max_lag_s = 0.0
        active = True
        timer: asyncio.TimerHandle

        def sample_event_loop_lag() -> None:
            nonlocal expected_sample_at, max_lag_s, timer
            now = loop.time()
            max_lag_s = max(max_lag_s, now - expected_sample_at)
            expected_sample_at = now + 0.05
            if active:
                timer = loop.call_later(0.05, sample_event_loop_lag)

        timer = loop.call_later(0.05, sample_event_loop_lag)
        started = time.perf_counter()
        def project(request: WsRequest, key: str, *, history: HistoryReader) -> Response | _PreparedThreadResponse:
            return self._handle_webui_thread_get(request, key, history=history, diagnostics=diagnostics)

        try:
            prepared = await self._project_session_history(
                request, key, project, channel="thread", authorized_key=authorized_key,
            )
            if isinstance(prepared, _PreparedThreadResponse):
                response = await asyncio.to_thread(
                    _encode_thread_response, prepared.data,
                    graph_references=_query_first(_parse_query(request.path), "context_graph_encoding") == "references-v1",
                    accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
                    extra_headers=prepared.headers, metrics=diagnostics.response,
                )
                if prepared.cache_key is not None and response.status_code == 200:
                    cached_headers = list(prepared.headers)
                    cached_headers.append(("Vary", "Accept-Encoding"))
                    if response.headers.get("Content-Encoding") == "gzip":
                        cached_headers.append(("Content-Encoding", "gzip"))
                    _put_cached_thread_bytes(prepared.cache_key, bytes(response.body), cached_headers)
            else:
                response = prepared
        finally:
            active = False
            timer.cancel()
        diagnostics.total_ms = (time.perf_counter() - started) * 1000
        diagnostics.event_loop_lag_ms = max_lag_s * 1000
        self._log_webui_thread_diagnostics(response, diagnostics)
        return response

    def _log_webui_thread_diagnostics(
        self,
        response: Response,
        diagnostics: _WebUIThreadDiagnostics,
    ) -> None:
        stats = diagnostics.transcript
        if not (
            diagnostics.total_ms >= _SLOW_WEBUI_HTTP_LOG_MS
            or stats.capped_by_bytes
            or stats.capped_by_records
        ):
            return
        self._log.warning(
            "webui thread replay session_hash={} status={} limit={} source_bytes={} "
            "parsed_records={} selected_bytes={} selected_records={} compacted_deltas={} "
            "capped_bytes={} capped_records={} "
            "truncated_turn={} replay_ms={} build_ms={} json_ms={} gzip_ms={} gzip={} "
            "response_bytes={} event_loop_lag_ms={} total_ms={}",
            diagnostics.session_hash or "unknown",
            response.status_code,
            stats.effective_limit,
            stats.source_bytes,
            stats.parsed_records,
            stats.selected_bytes,
            stats.selected_records,
            stats.compacted_delta_records,
            stats.capped_by_bytes,
            stats.capped_by_records,
            stats.truncated_oversized_turn,
            stats.replay_ms,
            round(diagnostics.build_ms, 1),
            round(diagnostics.response.json_encode_ms, 1),
            round(diagnostics.response.gzip_ms, 1),
            diagnostics.response.gzip_enabled,
            diagnostics.response.response_bytes,
            round(diagnostics.event_loop_lag_ms, 1),
            round(diagnostics.total_ms, 1),
        )

    def _handle_webui_thread_get(
        self,
        request: WsRequest,
        decoded_key: str,
        *,
        history: HistoryReader,
        diagnostics: _WebUIThreadDiagnostics | None = None,
    ) -> Response | _PreparedThreadResponse:
        if diagnostics is not None:
            diagnostics.session_hash = hashlib.sha256(decoded_key.encode("utf-8")).hexdigest()[:12]
        scope = self.workspaces.scope_for_session_key(decoded_key)

        query = _parse_query(request.path)
        raw_limit = _query_first(query, "limit")
        limit: int | None = None
        if raw_limit is not None and raw_limit.strip():
            try:
                limit = int(raw_limit)
            except ValueError:
                return _http_error(400, "invalid limit")
        direction = _query_first(query, "direction")
        if direction is not None and direction not in {"latest"}:
            return _http_error(400, "invalid direction")
        before = _query_first(query, "before")
        after = _query_first(query, "after")
        if after is not None:
            from nanobot.webui.transcript import decode_transcript_cursor

            if before is not None or direction is not None or decode_transcript_cursor(after) is None:
                return _http_error(400, "invalid navigation cursor")
        from nanobot.session.webui_turns import (
            websocket_turn_id,
            websocket_turn_transcript_persistence_failed,
            websocket_turn_wall_started_at,
        )

        chat_id = decoded_key.split(":", 1)[1]
        active_turn_started_at = websocket_turn_wall_started_at(chat_id)
        active_turn_id = websocket_turn_id(chat_id)
        active_turn_transcript_persistence_failed = (
            websocket_turn_transcript_persistence_failed(chat_id)
        )
        include_model_requests = _query_first(query, "include_model_requests") == "1"
        source_version = history.session_version
        scope_payload = scope.payload()
        revision_variant = {
            "include_model_requests": include_model_requests,
            "context_graph_encoding": _query_first(query, "context_graph_encoding"),
            "active_turn_id": active_turn_id,
            "active_turn_started_at": active_turn_started_at,
            "active_turn_transcript_persistence_failed": (
                active_turn_transcript_persistence_failed
            ),
            "before": before,
            "after": after,
            "direction": direction,
            "gateway_instance": self.tokens.instance_id,
            "limit": limit,
            "session_version": source_version,
            "workspace_scope": scope_payload,
        }
        revision = webui_transcript_revision(history=history, variant=revision_variant)
        thread_cache_key: _ThreadCacheKey | None = None
        if revision is not None:
            etag = _quoted_etag(revision)
            if _etag_matches(_case_insensitive_header(request.headers, "If-None-Match"), etag):
                return _http_response(b"", status=304, extra_headers=[*_NO_STORE_HEADERS, ("ETag", etag)])
            if active_turn_id is None and build_webui_thread_response is _DEFAULT_BUILD_WEBUI_THREAD_RESPONSE:
                from nanobot.webui.transcript import transcript_page_budget

                want_gzip = _accepts_gzip(_combined_list_header(request.headers, "Accept-Encoding"))
                max_page_records, max_page_bytes = transcript_page_budget()
                thread_cache_key = (
                    str(history.storage_path),
                    revision,
                    want_gzip,
                    max_page_records,
                    max_page_bytes,
                )
                cached_entry = _get_cached_thread_bytes(thread_cache_key)
                if cached_entry is not None:
                    cached_body, cached_headers = cached_entry
                    return _http_response(
                        cached_body,
                        status=200,
                        content_type="application/json; charset=utf-8",
                        extra_headers=cached_headers,
                    )
        build_started = time.perf_counter()
        replay_stats = diagnostics.transcript if diagnostics is not None else TranscriptReplayStats()
        data = build_webui_thread_response(
            decoded_key, history=history, include_model_requests=include_model_requests,
            augment_user_media=lambda paths, local: self.media.augment_transcript_user_media(paths, local, session_key=decoded_key),
            augment_assistant_media=lambda paths, urls: self.media.augment_transcript_media(paths, urls, session_key=decoded_key),
            augment_assistant_text=self.media.rewrite_local_markdown_images,
            session_messages_loader=lambda: self._read_session_messages(decoded_key),
            session_version_loader=lambda: source_version,
            active_turn_started_at=active_turn_started_at,
            active_turn_id=active_turn_id,
            active_turn_transcript_persistence_failed=(
                active_turn_transcript_persistence_failed
            ),
            limit=limit,
            before=before,
            after=after,
            stats=replay_stats,
        )
        if diagnostics is not None:
            diagnostics.build_ms = (time.perf_counter() - build_started) * 1000
        if data is None:
            return _http_error(404, "webui thread not found")
        data["workspace_scope"] = scope_payload
        response_headers = list(_NO_STORE_HEADERS)
        if revision is not None:
            response_headers.append(("ETag", _quoted_etag(revision)))
            data["revision"] = revision
        return _PreparedThreadResponse(
            data=data, headers=response_headers, cache_key=thread_cache_key,
        )

    def _handle_webui_trace_detail_get(self, request: WsRequest, decoded_key: str, *, history: HistoryReader) -> Response:
        detail_ref = _query_first(_parse_query(request.path), "ref")
        if not detail_ref:
            return _http_error(400, "missing trace detail ref")
        data = build_webui_trace_detail_response(detail_ref, history=history)
        if data is None:
            return _http_error(404, "trace detail not found")
        return _http_json_response(
            data,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            extra_headers=_NO_STORE_HEADERS,
        )

    def _handle_file_preview(self, request: WsRequest, key: str) -> Response:
        decoded_key = self._authorize_websocket_session(request, key)
        if isinstance(decoded_key, Response):
            return decoded_key
        query = _parse_query(request.path)
        path = _query_first(query, "path")
        is_probe = _query_first(query, "probe") == "1"
        metadata_only = _query_first(query, "metadata") == "1"
        try:
            scope = self.workspaces.scope_for_session_key(decoded_key)
            if metadata_only:
                payload = file_reference_payload(path, scope=scope)
            elif is_probe:
                payload = file_preview_availability_payload(path, scope=scope)
            else:
                payload = file_preview_payload(path, scope=scope)
        except WebUIFilePreviewError as e:
            if is_probe and not metadata_only and e.status in {400, 403, 404, 413, 415}:
                return _http_json_response({"available": False}, extra_headers=_NO_STORE_HEADERS)
            return _http_error(e.status, e.message)
        return _http_json_response(
            payload,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            extra_headers=_NO_STORE_HEADERS,
        )

    def _handle_session_automations(self, request: WsRequest, key: str) -> Response:
        decoded_key = self._authorize_websocket_session(request, key)
        if isinstance(decoded_key, Response):
            return decoded_key
        return _http_json_response(
            self.automation_routes.session_payload(decoded_key),
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    async def _handle_subagent_trace_detail_get(
        self, request: WsRequest, key: str, task_id: str,
    ) -> Response:
        from nanobot.agent.subagent import SubagentControlError

        session_key = self._authorize_websocket_session(request, key)
        if isinstance(session_key, Response):
            return session_key
        decoded_task_id = _decode_api_key(task_id)
        if decoded_task_id is None:
            return _http_error(400, "invalid task key")
        if self.subagent_service is None:
            return _http_error(503, "subagent service unavailable")
        try:
            record = await self.subagent_service.aget(decoded_task_id, session_key)
        except SubagentControlError:
            return _http_error(404, "task unavailable")
        child_key = record["session_key"]
        return await self._project_session_history(
            request, child_key, self._handle_webui_trace_detail_get, authorized_key=child_key,
        )

    async def _handle_subagent_thread_get(self, request: WsRequest, key: str, task_id: str) -> Response:
        from nanobot.agent.subagent import SubagentControlError

        session_key = self._authorize_websocket_session(request, key)
        if isinstance(session_key, Response):
            return session_key
        decoded_task_id = _decode_api_key(task_id)
        if decoded_task_id is None:
            return _http_error(400, "invalid task key")
        if self.subagent_service is None:
            return _http_error(503, "subagent service unavailable")
        try:
            record = await self.subagent_service.aget(decoded_task_id, session_key)
        except SubagentControlError:
            return _http_error(404, "task unavailable")
        child_key = record["session_key"]
        response = await self._handle_webui_thread_get_async(request, child_key, authorized_key=child_key)
        if response.status_code != 404:
            return response
        turn_id = f"subagent:{decoded_task_id}"
        base = {"chat_id": decoded_task_id, "turn_id": turn_id}
        events: list[dict[str, Any]] = [{
            **base,
            "event": "user_message",
            "turn_phase": "user",
            "starts_turn": True,
            "text": record["task_description"],
            "created_at_ms": int(record["created_at"] * 1000),
        }]
        if record["result"]:
            events.append({
                **base,
                "event": "message",
                "turn_phase": "answer",
                "text": record["result"],
                "created_at_ms": int((record["completed_at"] or record["created_at"]) * 1000),
            })
        return _http_json_response(
            {
                "schemaVersion": 3,
                "sessionKey": child_key,
                "projection": "events",
                "events": events,
                "active_turn_id": turn_id if record["state"] in {"queued", "running"} else None,
            },
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            extra_headers=_NO_STORE_HEADERS,
        )

    async def _handle_session_subagents_get(self, request: WsRequest, key: str) -> Response:
        decoded_key = self._authorize_websocket_session(request, key)
        if isinstance(decoded_key, Response):
            return decoded_key
        if self.subagent_service is None:
            return _http_json_response({"tasks": []}, extra_headers=_NO_STORE_HEADERS)
        tasks = await self.subagent_service.alist_for_parent(decoded_key)
        return _http_json_response(
            {"tasks": tasks},
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            extra_headers=_NO_STORE_HEADERS,
        )

    def _validate_subagent_mutation_target(
        self, payload: dict[str, Any],
    ) -> tuple[str, str] | MutationResult:
        parent_key = payload.get("session_key") or payload.get("parent_session_key")
        task_id = payload.get("task_id")
        if not isinstance(parent_key, str) or _API_KEY_RE.fullmatch(parent_key) is None:
            return MutationResult.failure(400, "invalid session_key")
        if not _is_websocket_channel_session_key(parent_key) or self._is_private_session(parent_key):
            return MutationResult.failure(404, "session not found")
        if not isinstance(task_id, str) or not task_id.strip() or len(task_id) > 128:
            return MutationResult.failure(400, "invalid task_id")
        return parent_key, task_id.strip()

    async def _handle_subagent_promote(self, payload: dict[str, Any]) -> MutationResult:
        from nanobot.agent.subagent import SubagentControlError

        validated = self._validate_subagent_mutation_target(payload)
        if isinstance(validated, MutationResult):
            return validated
        if self.subagent_service is None or self.session_manager is None:
            return MutationResult.failure(503, "subagent service unavailable")
        parent_key, task_id = validated
        scope = await self.workspaces.async_scope_for_session_key(parent_key)
        try:
            promoted_key, task = await self.subagent_service.promote(
                task_id,
                parent_key,
                workspace_scope_metadata=scope.metadata(),
            )
        except SubagentControlError as exc:
            status = 404 if str(exc) == "task unavailable" else 409
            return MutationResult.failure(status, str(exc))
        await SessionHandleResolver(self.session_manager).ahandle_for_session(promoted_key)
        return MutationResult.success({
            "chat_id": promoted_key.split(":", 1)[1],
            "session_key": promoted_key,
            "parent_session_key": parent_key,
            "task": task,
        })

    async def _handle_subagent_cancel(self, payload: dict[str, Any]) -> MutationResult:
        from nanobot.agent.subagent import SubagentControlError

        validated = self._validate_subagent_mutation_target(payload)
        if isinstance(validated, MutationResult):
            return validated
        if self.subagent_service is None:
            return MutationResult.failure(503, "subagent service unavailable")
        parent_key, task_id = validated
        try:
            task = await self.subagent_service.cancel(task_id, parent_key)
        except SubagentControlError as exc:
            status = 404 if str(exc) == "task unavailable" else 409
            return MutationResult.failure(status, str(exc))
        return MutationResult.success({"task": task})

    async def _mutate_session_delete(
        self, _connection: Any, _headers: Any, payload: dict[str, Any], params: MutationParams,
    ) -> MutationResult:
        key = payload.get("key")
        if not isinstance(key, str) or not key.strip():
            return MutationResult.failure(400, "missing session key")
        return await self._handle_session_delete(key, params)

    async def _handle_session_delete(self, key: str, params: MutationParams) -> MutationResult:
        if self.session_manager is None:
            return MutationResult.failure(503, "session manager unavailable")
        decoded_key = key
        if _API_KEY_RE.fullmatch(decoded_key) is None:
            return MutationResult.failure(400, "invalid session key")
        if not _is_websocket_channel_session_key(decoded_key) or self._is_private_session(decoded_key):
            return MutationResult.failure(404, "session not found")
        confirmed_ids = params.values.get("confirmed_automation_ids", [])
        if not _is_string_list(confirmed_ids):
            return MutationResult.failure(400, "invalid confirmed automation IDs")
        automation_jobs = self.automation_routes.session_jobs(decoded_key)
        # A new binding during the undo window needs its own confirmation.
        if not {job.id for job in automation_jobs}.issubset(confirmed_ids):
            return MutationResult.success(
                {
                    "deleted": False,
                    "blocked_by_automations": True,
                    "automations": serialize_automation_jobs(automation_jobs),
                }
            )
        await ensure_webui_archives_imported(self.session_manager.state)
        await self.automation_routes.remove_session_jobs(automation_jobs)
        draft_deleted = self.workspaces.discard_draft_scope(decoded_key)
        if self.discard_session is not None:
            await self.discard_session(decoded_key)
        session_deleted = await self.session_manager.state.delete(decoded_key)
        return MutationResult.success({"deleted": bool(draft_deleted or session_deleted)})


    async def _dispatch_media_routes(self, request: WsRequest, got: str) -> Response | None:
        m = _MEDIA_ROUTE_RE.match(got)
        if m:
            return await asyncio.to_thread(self._handle_media_fetch, m.group(1), m.group(2), request)
        return None

    def _handle_media_fetch(
        self, sig: str, payload: str, request: WsRequest | None = None
    ) -> Response:
        return self.media.serve_signed_media(
            sig,
            payload,
            request=request,
            scope_for_session=self._media_scope_for_session,
        )

    def _media_scope_for_session(self, reference: str) -> WorkspaceScope | None:
        key = channel_session_key(reference)
        if key is None:
            return self.workspaces.existing_scope_for_session_key(reference)
        if self.session_manager is not None and has_public_channel_history(self.session_manager, key):
            return self.workspaces.restricted_default_scope()
        return None

    async def _dispatch_misc_routes(self, request: WsRequest, got: str) -> Response | None:
        if got == "/api/sessions":
            return await self._handle_sessions_list(request)
        if got == "/api/commands":
            return self._handle_commands(request)
        if got == "/api/workspaces/directories":
            return await self._handle_workspace_directories(request)
        if got == "/api/workspaces":
            return await asyncio.to_thread(self._handle_workspaces, request)
        if got == "/api/webui/skills/search":
            return await self._handle_webui_skills_search(request)
        if got == "/api/webui/skills/trending":
            return await self._handle_webui_skills_trending(request)
        if got == "/api/webui/skills/trends":
            return await self._handle_webui_skill_trends(request)
        if got == "/api/webui/skills":
            return await self._handle_webui_skills(request)
        m = _SKILL_DETAIL_RE.match(got)
        if m:
            return await self._handle_webui_skill_detail(request, m.group(1))
        if got == "/api/webui/sidebar-state":
            return await self._handle_webui_sidebar_state(request)
        return None

    def _handle_commands(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        return _http_json_response(
            {"commands": builtin_command_palette()},
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    def _handle_workspaces(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        payload = self.workspaces.payload(can_change_project=True)  # Owner API authentication above.
        if _query_first(_parse_query(request.path), "locations") == "1":
            payload["locations"] = workspace_locations()
        return _http_json_response(
            payload,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    def _handle_workspace_favorite(self, payload: dict[str, Any]) -> MutationResult:
        try:
            favorites = self.workspaces.set_favorite_project(payload.get("path"), payload.get("pinned"))
        except WorkspaceScopeError as exc:
            return MutationResult.failure(exc.status, exc.message)
        except OSError:
            return MutationResult.failure(500, "could not save favorite folders")
        return MutationResult.success({"favorite_projects": favorites})

    def _handle_workspace_resolve_project(self, payload: dict[str, Any]) -> MutationResult:
        try:
            project = self.workspaces.resolve_project(payload.get("path"))
        except WorkspaceScopeError as exc:
            return MutationResult.failure(exc.status, exc.message)
        return MutationResult.success(project)

    async def _handle_workspace_directories(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        query = _parse_query(request.path)
        try:
            payload = await asyncio.to_thread(
                browse_workspace_directories,
                _query_first(query, "path") or "",
                default_workspace=self.workspaces.default_scope().project_path,
                query=_query_first(query, "q") or "",
                show_hidden=_query_first(query, "hidden") == "1",
                allow_partial=_query_first(query, "partial") == "1",
            )
        except WorkspaceScopeError as exc:
            return _http_error(exc.status, exc.message)
        return _http_json_response(
            dict(payload),
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    async def _load_webui_skills(self) -> dict[str, Any]:
        return await asyncio.to_thread(
            webui_skills_payload,
            self.skills_workspace_path,
            disabled_skills=set(self.disabled_skills),
        )

    async def _handle_webui_skills(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        return _http_json_response(
            await self._load_webui_skills(),
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    async def _handle_webui_skills_search(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        params = _parse_query(request.path)
        query = _query_first(params, "q") or ""
        provider = _query_first(params, "provider") or "all"
        try:
            payload = await search_marketplace_skills(
                query,
                self.skills_workspace_path,
                provider=provider,
            )
        except SkillsMarketplaceError as exc:
            return _http_error(exc.status, exc.message)
        except Exception:
            self._log.exception("skills marketplace search failed")
            return _http_error(500, "skills marketplace search failed")
        return _http_json_response(payload)

    async def _handle_webui_skills_trending(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        provider = _query_first(_parse_query(request.path), "provider") or "all"
        try:
            payload = await trending_marketplace_skills(
                self.skills_workspace_path,
                provider=provider,
            )
        except SkillsMarketplaceError as exc:
            return _http_error(exc.status, exc.message)
        except Exception:
            self._log.exception("skills marketplace trending lookup failed")
            return _http_error(500, "skills marketplace trending lookup failed")
        return _http_json_response(payload)

    async def _handle_webui_skill_trends(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        skill_ids = _parse_query(request.path).get("id", [])
        try:
            payload = await marketplace_skill_trends(skill_ids)
        except Exception:
            self._log.exception("skills.sh trend history lookup failed")
            return _http_error(500, "skills.sh trend history lookup failed")
        return _http_json_response(payload)

    async def _handle_webui_skill_install(
        self,
        connection: Any,
        headers: Any,
        params: MutationParams,
    ) -> MutationResult:
        if not await asyncio.to_thread(self._allow_webui_package_install, connection, headers):
            return MutationResult.failure(403, "remote skill installation is disabled")
        if self._skill_install_lock.locked():
            return MutationResult.failure(409, "another skill installation is already in progress")

        provider = _mutation_text(params, "provider") or "skills_sh"
        source = _mutation_text(params, "source") or ""
        skill_id = _mutation_text(params, "skill") or ""
        version = _mutation_text(params, "version") or ""
        async with self._skill_install_lock:
            try:
                action = await install_marketplace_skill(
                    source,
                    skill_id,
                    self.skills_workspace_path,
                    provider=provider,
                    version=version,
                )
            except SkillsMarketplaceError as exc:
                return MutationResult.failure(exc.status, exc.message)
            except Exception:
                self._log.exception("skill installation failed")
                return MutationResult.failure(500, "skill installation failed")
        return MutationResult.success({
            **(await self._load_webui_skills()),
            "last_action": action,
        })

    def _allow_webui_package_install(self, connection: Any, headers: Any) -> bool:
        if _is_local_browser_request(connection, headers):
            return True
        try:
            return bool(
                self.settings.config.load().tools.webui_allow_remote_package_install
            )
        except Exception:
            self._log.exception("failed to load remote package install policy")
            return False

    async def _handle_webui_skill_update(self, params: MutationParams) -> MutationResult:
        name = _mutation_text(params, "name") or ""
        raw_enabled = params.values.get("enabled")
        if isinstance(raw_enabled, bool):
            enabled = raw_enabled
        elif isinstance(raw_enabled, str) and raw_enabled.lower() in {"true", "false"}:
            enabled = raw_enabled.lower() == "true"
        else:
            return MutationResult.failure(400, "enabled must be true or false")
        try:
            action = await asyncio.to_thread(
                self.settings.config.run_serialized,
                lambda config_path: set_webui_skill_enabled(
                    self.skills_workspace_path,
                    name,
                    enabled=enabled,
                    disabled_skills=self.disabled_skills,
                    config_path=config_path,
                ),
            )
        except SkillManagementError as exc:
            return MutationResult.failure(exc.status, exc.message)
        self._apply_skill_state()
        return MutationResult.success({
            **(await self._load_webui_skills()),
            "last_action": action,
        })

    async def _handle_webui_skill_delete(
        self,
        connection: Any,
        headers: Any,
        params: MutationParams,
    ) -> MutationResult:
        if not _is_local_browser_request(connection, headers):
            return MutationResult.failure(403, "remote skill deletion is disabled")
        name = _mutation_text(params, "name") or ""
        try:
            action = await asyncio.to_thread(
                self.settings.config.run_serialized,
                lambda config_path: delete_webui_skill(
                    self.skills_workspace_path,
                    name,
                    disabled_skills=self.disabled_skills,
                    config_path=config_path,
                ),
            )
        except SkillManagementError as exc:
            return MutationResult.failure(exc.status, exc.message)
        self._apply_skill_state()
        return MutationResult.success({
            **(await self._load_webui_skills()),
            "last_action": action,
        })

    def _apply_skill_state(self) -> None:
        if self.skill_state_action is not None:
            self.skill_state_action(set(self.disabled_skills))

    async def _handle_webui_skill_detail(self, request: WsRequest, raw_name: str) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        from urllib.parse import unquote

        name = unquote(raw_name)
        if not name or "/" in name or "\\" in name:
            return _http_error(400, "invalid skill name")
        payload = await asyncio.to_thread(
            webui_skill_detail_payload,
            self.skills_workspace_path,
            name,
            disabled_skills=set(self.disabled_skills),
        )
        if payload is None:
            return _http_error(404, "skill not found")
        return _http_json_response(
            payload,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    async def _handle_webui_sidebar_state(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        try:
            state = await self.sidebar_state.read()
        except (OSError, ValueError):
            self._log.exception("failed to read webui sidebar state")
            return _http_error(500, "failed to read sidebar state")
        return _http_json_response(
            state,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    async def _handle_webui_sidebar_state_update(self, payload: dict[str, Any]) -> MutationResult:
        state_value = payload.get("state")
        if state_value is None:
            return MutationResult.failure(400, "missing state")
        if not isinstance(state_value, dict):
            return MutationResult.failure(400, "state must be an object")
        try:
            state = await self.sidebar_state.write(cast(dict[str, Any], state_value))
        except ValueError as e:
            return MutationResult.failure(400, str(e))
        except OSError:
            self._log.exception("failed to write webui sidebar state")
            return MutationResult.failure(500, "failed to write sidebar state")
        return MutationResult.success(state)


    async def _mutate_star_prompt(self, action: Literal["claim", "dismiss"]) -> MutationResult:
        try:
            show = await asyncio.to_thread(update_star_prompt, action)
        except (OSError, ValueError, TimeoutError):
            self._log.exception("failed to persist star invitation state")
            return MutationResult.failure(500, "failed to save reminder preference")
        return MutationResult.success({"show": show})

    def _serve_static(
        self,
        request_path: str,
        *,
        accept_encoding: str = "",
        if_none_match: str = "",
    ) -> Response | None:
        assert self.static_dist_path is not None
        rel = request_path.lstrip("/")
        if not rel:
            rel = "index.html"
        if ".." in rel.split("/") or rel.startswith("/"):
            return _http_error(403, "Forbidden")
        candidate = (self.static_dist_path / rel).resolve()
        try:
            candidate.relative_to(self.static_dist_path)
        except ValueError:
            return _http_error(403, "Forbidden")
        if not candidate.is_file():
            index = self.static_dist_path / "index.html"
            if index.is_file():
                candidate = index
            else:
                return None
        ctype, _ = mimetypes.guess_type(candidate.name)
        if ctype is None:
            ctype = "application/octet-stream"
        utf8_text = ctype.startswith("text/") or ctype in {
            "application/javascript",
            "application/json",
        }
        compressible = utf8_text or ctype == "image/svg+xml"
        response_path = candidate
        extra_headers: list[tuple[str, str]] = []
        if compressible:
            extra_headers.append(("Vary", "Accept-Encoding"))
            gzip_candidate = candidate.with_name(f"{candidate.name}.gz")
            if _accepts_gzip(accept_encoding) and gzip_candidate.is_file():
                response_path = gzip_candidate
                extra_headers.append(("Content-Encoding", "gzip"))
        try:
            stat = response_path.stat()
            etag = f'W/"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
            if candidate.name == "index.html":
                cache = "no-cache"
            else:
                cache = "public, max-age=31536000, immutable"
            extra_headers.append(("ETag", etag))
            if if_none_match and _etag_matches(if_none_match, etag):
                return _http_response(
                    b"",
                    status=304,
                    content_type=f"{ctype}; charset=utf-8" if utf8_text else ctype,
                    extra_headers=[("Cache-Control", cache), *extra_headers],
                )
            body = _read_static_bytes_cached(response_path, stat.st_mtime_ns, stat.st_size)
        except OSError as e:
            self._log.warning("static: failed to read {}: {}", response_path, e)
            return _http_error(500, "Internal Server Error")
        if utf8_text:
            ctype = f"{ctype}; charset=utf-8"
        return _http_response(
            body,
            status=200,
            content_type=ctype,
            extra_headers=[("Cache-Control", cache), *extra_headers],
        )

    _DIRECT_MUTATIONS: ClassVar[dict[str, _WebUIDirectMutation]] = {
        "sessions.archive": _WebUIDirectMutation(
            None,
            lambda self, _conn, _hdrs, payload, _params: self._handle_sessions_archive(payload),
        ),
        "session.delete": _WebUIDirectMutation(
            None,
            _mutate_session_delete,
        ),
        "subagent.promote": _WebUIDirectMutation(
            "/api/webui/subagents/promote",
            lambda self, _conn, _hdrs, payload, _params: self._handle_subagent_promote(payload),
        ),
        "subagent.cancel": _WebUIDirectMutation(
            "/api/webui/subagents/cancel",
            lambda self, _conn, _hdrs, payload, _params: self._handle_subagent_cancel(payload),
        ),
        "skill.install": _WebUIDirectMutation(
            "/api/webui/skills/install",
            lambda self, conn, hdrs, _payload, params: self._handle_webui_skill_install(conn, hdrs, params),
        ),
        "skill.update": _WebUIDirectMutation(
            "/api/webui/skills/update",
            lambda self, _conn, _hdrs, _payload, params: self._handle_webui_skill_update(params),
        ),
        "skill.delete": _WebUIDirectMutation(
            "/api/webui/skills/delete",
            lambda self, conn, hdrs, _payload, params: self._handle_webui_skill_delete(conn, hdrs, params),
        ),
        "sidebar.update": _WebUIDirectMutation(
            "/api/webui/sidebar-state/update",
            lambda self, _conn, _hdrs, payload, _params: self._handle_webui_sidebar_state_update(payload),
        ),
        "workspace.favorite": _WebUIDirectMutation(
            "/api/workspaces/favorite",
            lambda self, _conn, _hdrs, payload, _params: asyncio.to_thread(
                self._handle_workspace_favorite, payload,
            ),
        ),
        "workspace.resolve_project": _WebUIDirectMutation(
            "/api/workspaces/resolve-project",
            lambda self, _conn, _hdrs, payload, _params: asyncio.to_thread(
                self._handle_workspace_resolve_project, payload,
            ),
        ),
    }
    _STATIC_MUTATION_PATHS: ClassVar[frozenset[str]] = frozenset({
        *(f"/api/webui/automations/{op.replace('_', '-')}" for op in _AUTOMATION_MUTATION_ACTIONS),
        *(f"/api/webui/recovery/{op}" for op in _RECOVERY_MUTATION_ACTIONS),
        *(f"/api/webui/star-prompt/{op}" for op in _STAR_PROMPT_MUTATION_ACTIONS),
        *(route.http_path for route in _DIRECT_MUTATIONS.values() if route.http_path is not None),
    })


_STATIC_CACHE_LOCK = threading.Lock()
_STATIC_CACHE_MAX_ENTRIES = 256
_STATIC_CACHE_MAX_BYTES = 32 * 1024 * 1024
_STATIC_CACHE: OrderedDict[tuple[str, int, int], bytes] = OrderedDict()
_static_cache_bytes = 0


def _read_static_bytes_cached(path: Path, mtime_ns: int, size: int) -> bytes:
    global _static_cache_bytes
    key = (str(path), mtime_ns, size)
    with _STATIC_CACHE_LOCK:
        cached = _STATIC_CACHE.get(key)
        if cached is not None:
            _STATIC_CACHE.move_to_end(key)
            return cached
    data = path.read_bytes()
    if len(data) <= _STATIC_CACHE_MAX_BYTES // 4:
        with _STATIC_CACHE_LOCK:
            if key not in _STATIC_CACHE:
                _STATIC_CACHE[key] = data
                _static_cache_bytes += len(data)
                while (
                    len(_STATIC_CACHE) > _STATIC_CACHE_MAX_ENTRIES
                    or _static_cache_bytes > _STATIC_CACHE_MAX_BYTES
                ):
                    _, evicted = _STATIC_CACHE.popitem(last=False)
                    _static_cache_bytes -= len(evicted)
    return data


def _is_string_list(value: object) -> TypeGuard[list[str]]:
    return isinstance(value, list) and all(isinstance(item, str) for item in cast(list[object], value))


def _is_archive_key_list(value: object) -> TypeGuard[list[str]]:
    return _is_string_list(value) and all(
        (_API_KEY_RE.fullmatch(key) and webui_chat_id(key)) or external_session_title(key) is not None
        for key in value
    )


def _is_websocket_channel_session_key(key: str) -> bool:
    return is_webui_session_key(key)
