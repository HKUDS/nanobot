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
from typing import (
    TYPE_CHECKING,
    Any,
    ClassVar,
    Generic,
    Literal,
    Protocol,
    TypeGuard,
    TypeVar,
    cast,
)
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
from nanobot.session.session_handles import SessionHandle, SessionHandleResolver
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
from nanobot.webui.http_utils import case_insensitive_header as _case_insensitive_header
from nanobot.webui.http_utils import combined_list_header as _combined_list_header
from nanobot.webui.http_utils import etag_matches as _etag_matches
from nanobot.webui.http_utils import http_error as _http_error
from nanobot.webui.http_utils import http_json_response as _http_json_response
from nanobot.webui.http_utils import http_response as _http_response
from nanobot.webui.http_utils import is_local_browser_request as _is_local_browser_request
from nanobot.webui.http_utils import is_loopback_host as _is_loopback_host
from nanobot.webui.http_utils import (
    is_trusted_proxy_authenticated_request as _is_trusted_proxy_authenticated_request,
)
from nanobot.webui.http_utils import issue_route_secret_matches as _issue_route_secret_matches
from nanobot.webui.http_utils import normalize_config_path as _normalize_config_path
from nanobot.webui.http_utils import parse_query as _parse_query
from nanobot.webui.http_utils import parse_request_path as _parse_request_path
from nanobot.webui.http_utils import query_first as _query_first
from nanobot.webui.http_utils import safe_host_header as _safe_host_header
from nanobot.webui.ingress_policy import WebUIIngressPolicy
from nanobot.webui.media_gateway import WebUIMediaGateway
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
from nanobot.webui.sidebar_state import WebUISidebarState, ensure_webui_archives_imported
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
_MISC_AUTH_ROUTES = frozenset({"/api/commands", "/api/workspaces", "/api/workspaces/directories", "/api/webui/skills",
    "/api/webui/skills/search", "/api/webui/skills/trending", "/api/webui/skills/trends", "/api/webui/sidebar-state"})

def _quoted_etag(revision: str) -> str: return f'"{revision}"'
def _accept_encoding(request: WsRequest) -> str: return _combined_list_header(request.headers, "Accept-Encoding")

@dataclass(slots=True)
class _WebUIThreadDiagnostics:
    transcript: TranscriptReplayStats = field(default_factory=TranscriptReplayStats)
    response: JSONResponseMetrics = field(default_factory=JSONResponseMetrics)
    session_hash: str = ""
    build_ms: float = 0.0
    total_ms: float = 0.0
    event_loop_lag_ms: float = 0.0

_REMOTE_MUTATION_ACTIONS = frozenset({"discover", "pair_start", "pair_preview", "pair_finish", "pair_cancel",
    "pair_route", "inspect", "pick_file", "save", "rename", "connect", "disconnect", "remove", "fingerprint",
    "trust"})
_AUTOMATION_MUTATION_ACTIONS = frozenset({"enable", "disable", "delete", "run", "update", "change_chat"})
_RECOVERY_MUTATION_ACTIONS = frozenset({"continue", "dismiss"})
_STAR_PROMPT_MUTATION_ACTIONS: frozenset[Literal["claim", "dismiss"]] = frozenset({"claim", "dismiss"})

@dataclass(frozen=True, slots=True)
class _WebUIDirectMutation:
    http_path: str | None
    dispatch: Callable[[GatewayHTTPHandler, Any, Any, dict[str, Any], MutationParams], Awaitable[MutationResult]]

# The Windows registry can override .js to text/plain. Browsers then reject module scripts (#5190).
for _ext, _ctype in ((".js", "application/javascript"), (".mjs", "application/javascript"), (".css", "text/css"),
    (".html", "text/html"), (".json", "application/json"), (".svg", "image/svg+xml"), (".wasm", "application/wasm")):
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
_SESSION_SUBAGENT_TRACE_DETAIL_RE = re.compile(r"^/api/sessions/([^/]+)/subagents/([^/]+)/webui-thread/trace-detail$")
_SESSION_SUBAGENT_THREAD_RE = re.compile(r"^/api/sessions/([^/]+)/subagents/([^/]+)/webui-thread$")
_SESSION_SUBAGENTS_RE = re.compile(r"^/api/sessions/([^/]+)/subagents$")
_SESSION_DELETE_RE = re.compile(r"^/api/sessions/([^/]+)/delete$")
_MEDIA_ROUTE_RE = re.compile(r"^/api/media/([A-Za-z0-9_-]+)/([A-Za-z0-9_-]+)$")
_SKILL_DETAIL_RE = re.compile(r"^/api/webui/skills/([^/]+)$")

def _decode_api_key(raw_key: str) -> str | None:
    key = unquote(raw_key)
    return None if _API_KEY_RE.match(key) is None else key

def _default_model_name_from_config(config_path: Path | None = None) -> str | None:
    try:
        from nanobot.config.loader import load_config
        return load_config(config_path).resolve_preset().model.strip() or None
    except Exception as e:
        logger.debug("bootstrap model_name could not load from config: {}", e)
        return None

def _resolve_bootstrap_model_name(runtime_name: Callable[[], str | None] | None,
    config_path: Path | None = None) -> str:
    if runtime_name is not None:
        try:
            raw = runtime_name()
        except Exception as e:
            logger.debug("bootstrap runtime model resolver failed: {}", e)
        else:
            if isinstance(raw, str) and (stripped := raw.strip()):
                return stripped
    return _default_model_name_from_config(config_path) or ""
_ProjectionResult = TypeVar("_ProjectionResult", covariant=True)
_CacheKey = TypeVar("_CacheKey")
_CacheValue = TypeVar("_CacheValue")

class _HistoryProjection(Protocol[_ProjectionResult]):
    def __call__(self, request: WsRequest, key: str, /, *, history: HistoryReader) -> _ProjectionResult: ...
_ThreadCacheKey = tuple[str, str, bool, int, int]

@dataclass
class _PreparedThreadResponse:
    data: dict[str, Any]
    headers: list[tuple[str, str]]
    cache_key: _ThreadCacheKey | None = None

class _BoundedByteCache(Generic[_CacheKey, _CacheValue]):
    def __init__(self, max_entries: int, max_bytes: int) -> None:
        self._lock = threading.Lock()
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._entries: OrderedDict[_CacheKey, tuple[int, _CacheValue]] = OrderedDict()
        self._bytes = 0

    def get(self, key: _CacheKey) -> _CacheValue | None:
        with self._lock:
            if (entry := self._entries.get(key)) is not None:
                self._entries.move_to_end(key)
                return entry[1]
        return None

    def put(self, key: _CacheKey, size: int, value: _CacheValue, *, overwrite: bool = True) -> None:
        if size > self._max_bytes // 4:
            return
        with self._lock:
            if not overwrite and key in self._entries:
                return
            if (existing := self._entries.pop(key, None)) is not None:
                self._bytes -= existing[0]
            self._entries[key] = (size, value)
            self._bytes += size
            while len(self._entries) > self._max_entries or self._bytes > self._max_bytes:
                self._bytes -= self._entries.popitem(last=False)[1][0]
_DEFAULT_BUILD_WEBUI_THREAD_RESPONSE = build_webui_thread_response
_THREAD_CACHE: _BoundedByteCache[_ThreadCacheKey, tuple[bytes, list[tuple[str, str]]]] = _BoundedByteCache(64, 16 * 1024 * 1024)
_STATIC_CACHE: _BoundedByteCache[tuple[str, int, int], bytes] = _BoundedByteCache(256, 32 * 1024 * 1024)

def _encode_thread_response(data: dict[str, Any], *, graph_references: bool, **kwargs: Any) -> Response:
    if graph_references:
        graphs: dict[str, object] = {}
        references: dict[int, tuple[str, ContextGraph]] = {}
        nodes: list[object] = []
        edges: list[object] = []
        node_ids: dict[int, int] = {}
        edge_ids: dict[int, int] = {}
        def index(value: object, values: list[object], ids: dict[int, int]) -> int:
            if (identity := id(value)) not in ids:
                ids[identity] = len(values)
                values.append(value)
            return ids[identity]
        def reference(graph: ContextGraph) -> str:
            if (identity := id(graph)) not in references:
                key = str(len(graphs))
                references[identity] = (key, graph)
                graphs[key] = {"nodes": [index(n, nodes, node_ids) for n in graph["nodes"]],
                    "edges": [index(e, edges, edge_ids) for e in graph["edges"]]}
            return references[identity][0]
        for event in data.get("events", []):
            if "context_graph" in event:
                event["context_graph_ref"] = reference(event.pop("context_graph"))
            if isinstance(snapshot := event.get("context_snapshot"), dict) and "graph" in snapshot:
                typed = cast(dict[str, Any], snapshot)
                event["context_snapshot"] = {k: v for k, v in typed.items() if k != "graph"} | {
                    "graph_ref": reference(typed["graph"])}
        data.update(context_graphs=graphs, context_graph_nodes=nodes, context_graph_edges=edges)
    return _http_json_response(data, **kwargs)

class GatewayHTTPHandler:
    def __init__(self, *, config: WebSocketConfig, session_manager: SessionManager | None,
        static_dist_path: Path | None, runtime_model_name: Callable[[], str | None] | None, runtime_surface: str,
        runtime_capabilities_overrides: dict[str, Any] | None, bus: MessageBus, tokens: GatewayTokenStore,
        media: WebUIMediaGateway, ingress: WebUIIngressPolicy, workspaces: WebUIWorkspaceController,
        settings: WebUISettingsServices, skills_workspace_path: Path, disabled_skills: set[str] | None = None,
        automation_routes: WebUIAutomationRoutes, channel_feature_action: Callable[..., Any] | None = None,
        channel_runtime_status: Callable[[], dict[str, Any]] | None = None, mcp_runtime_snapshot: Callable[[],
        MCPRuntimeSnapshot] | None = None, mcp_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        mcp_apply_proxy: Callable[[str, str], None] | None = None, image_generation_reload: Callable[[],
        Awaitable[dict[str, Any]]] | None = None, skill_state_action: Callable[[set[str]], None] | None = None,
        request_gateway_stop: Callable[[], None] | None = None, recovery_action: (Callable[[str, dict[str, Any]],
        Awaitable[dict[str, Any]]] | None) = None, discard_session: Callable[[str], Awaitable[None]] | None = None,
        subagent_service: SubagentService | None = None, log: Any = logger) -> None:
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
            settings.config.path.parent / "webui", local_gateway_id=tokens.instance_id)
        self.skills_workspace_path = skills_workspace_path
        self.disabled_skills: set[str] = (disabled_skills if disabled_skills is not None else set())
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
        self.settings_routes = WebUISettingsRouter(settings=settings, bus=bus, logger=self._log,
            check_api_token=self.check_api_token, parse_query=_parse_query, json_response=_http_json_response,
            error_response=_http_error, runtime_surface=runtime_surface, runtime_capabilities=self._capabilities,
            channel_feature_action=channel_feature_action, channel_runtime_status=channel_runtime_status,
            mcp_runtime_snapshot=mcp_runtime_snapshot, mcp_reload=mcp_reload, mcp_apply_proxy=mcp_apply_proxy,
            image_generation_reload=image_generation_reload, mcp_oauth_redirect_uri=self._mcp_oauth_redirect_uri)

    def gateway_identity(self, *, can_import_profile: bool = False) -> dict[str, object]:
        from nanobot.webui.client_contract import gateway_identity
        return gateway_identity(self.tokens.instance_id, can_stop_gateway=self.request_gateway_stop is not None,
            can_import_profile=can_import_profile)

    def check_api_token(self, request: WsRequest) -> bool:
        return True if getattr(request, '_nanobot_trusted_proxy_authenticated', False) else self.tokens.check_api_token(request)

    async def dispatch(self, connection: Any, request: WsRequest) -> Any | None:
        got, _ = _parse_request_path(request.path)
        started = time.perf_counter()
        response: Any | None = None
        setattr(request, "_nanobot_trusted_proxy_authenticated",
            _is_trusted_proxy_authenticated_request(connection, request.headers, self.config))
        try:
            if self._is_webui_mutation_path(got):
                return _http_error(405, "WebUI mutations require an authenticated WebSocket")
            with self.bus.admission.activity():
                response = await self._dispatch_resolved(connection, request, got)
            return response
        except RuntimeMaintenanceError:
            return _http_error(503, "Gateway update is being verified. Retry shortly.")
        finally:
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            if (elapsed_ms >= _SLOW_WEBUI_HTTP_LOG_MS and (got.startswith("/api/") or got == "/webui/bootstrap")
                    and not got.endswith("/webui-thread")):
                status = getattr(response, "status_code", None)
                self._log.warning("slow webui http route path={} status={} duration_ms={}", got,
                    "none" if status is None else status, elapsed_ms)

    async def dispatch_webui_mutation(self, connection: Any, action: str, payload: dict[str, Any]) -> MutationResult:
        headers = getattr(getattr(connection, "request", None), "headers", None) or Headers()
        params = MutationParams(payload)
        try:
            with self.bus.admission.activity():
                if action.startswith("settings."):
                    return await self.settings_routes.dispatch_mutation(connection, headers, action, params)
                if (direct := self._DIRECT_MUTATIONS.get(action)) is not None:
                    return await direct.dispatch(self, connection, headers, payload, params)
                kind, _, operation = action.partition(".")
                if kind == "profile_import" and operation in {"preview", "apply"}:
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
                        return MutationResult.failure(409, "profile_import_failed")
                if kind == "remote" and operation in _REMOTE_MUTATION_ACTIONS:
                    from pydantic import ValidationError

                    from nanobot.webui.remote_ssh import RemoteError
                    if not self._allow_local_access(connection, headers):
                        return MutationResult.failure(403, "remote_connections_local_only")
                    try:
                        return MutationResult.success(await self.remote_instances.action(operation, payload))
                    except RemoteError as exc:
                        return MutationResult.failure(400, str(exc))
                    except ValidationError:
                        return MutationResult.failure(400, "invalid_profile")
                    except OSError:
                        return MutationResult.failure(500, "local_io_error")
                if kind == "automation" and operation in _AUTOMATION_MUTATION_ACTIONS:
                    return await self.automation_routes.mutate(params, operation.replace("_", "-"))
                if kind == "recovery" and operation in _RECOVERY_MUTATION_ACTIONS:
                    if self.recovery_action is None:
                        return MutationResult.failure(503, "WebUI recovery is unavailable")
                    try:
                        return MutationResult.success(await self.recovery_action(operation, payload))
                    except RecoveryActionError as exc:
                        return MutationResult.failure(exc.status, str(exc))
                if kind == "star_prompt" and operation in _STAR_PROMPT_MUTATION_ACTIONS:
                    try:
                        return MutationResult.success({"show": await asyncio.to_thread(update_star_prompt, operation)})
                    except (OSError, ValueError, TimeoutError):
                        self._log.exception("failed to persist star invitation state")
                        return MutationResult.failure(500, "failed to save reminder preference")
        except RuntimeMaintenanceError:
            return MutationResult.failure(503, "Gateway update is being verified. Retry shortly.")
        return MutationResult.failure(404, "unknown WebUI mutation action")

    def allow_profile_import(self, connection: Any, headers: Headers | None = None) -> bool:
        from nanobot.installation_receipt import is_desktop_install
        if headers is None:
            headers = getattr(getattr(connection, "request", None), "headers", None) or Headers()
        return (self.session_manager is not None and any(token.startswith("nanobot-window/") for token in _case_insensitive_header(headers,
            "User-Agent").split()) and self._allow_local_access(connection,
            headers) and not _is_trusted_proxy_authenticated_request(connection, headers,
            self.config) and is_desktop_install())

    def _is_webui_mutation_path(self, path: str) -> bool:
        return (path.startswith("/api/remote-instances/") or self.settings_routes.is_mutation_path(path)
            or _SESSION_DELETE_RE.match(path) is not None or path in self._STATIC_MUTATION_PATHS)

    async def _dispatch_resolved(self, connection: Any, request: WsRequest, got: str) -> Any | None:
        if got == "/api/settings/background-style":
            if not self.check_api_token(request):
                return _http_error(401, "Unauthorized")
            from nanobot.webui.background import load_background_style
            return _http_json_response(await asyncio.to_thread(load_background_style,
                self.settings.config.path.parent / "webui"), extra_headers=_NO_STORE_HEADERS)
        if got == "/api/settings/background":
            if not self.check_api_token(request):
                return _http_error(401, "Unauthorized")
            try:
                body = await asyncio.to_thread((self.settings.config.path.parent / "webui" / "background.png").read_bytes)
            except FileNotFoundError:
                return _http_error(404, "Background not found")
            return _http_response(body, content_type="image/png", extra_headers=[
                ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff")])
        if got == "/api/remote-instances":
            if not self.check_api_token(request):
                return _http_error(401, "Unauthorized")
            if not self._allow_local_access(connection, request.headers):
                return _http_error(403, "remote_connections_local_only")
            parsed = urlsplit(request.path)
            try:
                if parsed.fragment or len(parsed.query) > 4096:
                    raise ValueError
                query = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True, max_num_fields=20)
                if query.keys() - {"check"} or any(_UUID_RE.fullmatch(k) is None for k in query.get("check", [])):
                    raise ValueError
            except ValueError:
                return _http_error(400, "invalid_health_check")
            check = {key.lower() for key in query.get("check", [])}
            try:
                result = await self.remote_instances.health(check) if check else self.remote_instances.snapshot()
            except OSError:
                return _http_error(500, "local_io_error")
            return _http_json_response(result, extra_headers=_NO_STORE_HEADERS)
        if got == "/api/webui/local-document":
            if not self._allow_local_access(connection, request.headers):
                return _http_error(403, "Local access required")
            secret = self.config.token_issue_secret.strip() or self.config.token.strip()
            try:
                authorized = bool(secret) and _issue_route_secret_matches(request.headers, secret)
            except (MultipleValuesError, TypeError):
                authorized = False
            if not authorized:
                return _http_error(401, "Unauthorized")
            ticket = _case_insensitive_header(request.headers, "X-Nanobot-Document")
            path = await asyncio.to_thread(self.media.resolve_document, ticket, self._media_scope_for_session)
            return _http_error(404, "Document unavailable") if path is None else _http_json_response(
                {"path": str(path)}, extra_headers=_NO_STORE_HEADERS)
        if self.config.token_issue_path and got == _normalize_config_path(self.config.token_issue_path):
            if secret := (self.config.token_issue_secret.strip() or self.config.token.strip()):
                if not _issue_route_secret_matches(request.headers, secret):
                    return connection.respond(401, "Unauthorized")
            else:
                self._log.warning("token_issue_path is set but token_issue_secret is empty; "
                    "any client can obtain connection tokens — set token_issue_secret for production.")
            if not self.tokens.can_issue():
                self._log.error("too many outstanding issued tokens ({}), rejecting issuance",
                    len(self.tokens.issued_tokens))
                return _http_json_response({"error": "too many outstanding tokens"}, status=429,
                    extra_headers=_NO_STORE_HEADERS)
            return _http_json_response(token_response_payload(self.tokens.issue_token(self.config.token_ttl_s),
                self.config.token_ttl_s), extra_headers=_NO_STORE_HEADERS)
        if got in {"/webui/bootstrap", "/webui/terminal"}:
            return await self._handle_bootstrap(connection, request, terminal_probe=got == "/webui/terminal")
        if (response := await self.settings_routes.dispatch(connection, request, got)) is not None:
            return response
        if (response := await self._dispatch_session_routes(request, got)) is not None:
            return response
        if m := _MEDIA_ROUTE_RE.match(got):
            return await asyncio.to_thread(self._handle_media_fetch, m.group(1), m.group(2), request)
        if (response := await self.automation_routes.dispatch_read(request, got, self.check_api_token)) is not None:
            return response
        if got == "/api/sessions":
            return await self._handle_sessions_list(request)
        skill_match = _SKILL_DETAIL_RE.match(got)
        if got in _MISC_AUTH_ROUTES or skill_match:
            if not self.check_api_token(request):
                return _http_error(401, "Unauthorized")
            ae = _accept_encoding(request)
            if got == "/api/commands":
                return _http_json_response({"commands": builtin_command_palette()}, accept_encoding=ae)
            if got == "/api/workspaces":
                def _load_workspaces() -> dict[str, Any]:
                    payload = self.workspaces.payload(can_change_project=True)
                    if _query_first(_parse_query(request.path), "locations") == "1":
                        payload["locations"] = workspace_locations()
                    return payload
                return _http_json_response(await asyncio.to_thread(_load_workspaces), accept_encoding=ae)
            if got == "/api/workspaces/directories":
                query = _parse_query(request.path)
                try:
                    dir_payload = await asyncio.to_thread(browse_workspace_directories, _query_first(query,
                        "path") or "", default_workspace=self.workspaces.default_scope().project_path,
                        query=_query_first(query, "q") or "", show_hidden=_query_first(query, "hidden") == "1",
                        allow_partial=_query_first(query, "partial") == "1")
                except WorkspaceScopeError as exc:
                    return _http_error(exc.status, exc.message)
                return _http_json_response(dict(dir_payload), accept_encoding=ae)
            if got == "/api/webui/skills":
                return _http_json_response(await self._load_webui_skills(), accept_encoding=ae)
            if got in {"/api/webui/skills/search", "/api/webui/skills/trending"}:
                params = _parse_query(request.path)
                provider = _query_first(params, "provider") or "all"
                err = ("skills marketplace search failed" if got.endswith("/search")
                    else "skills marketplace trending lookup failed")
                try:
                    data = await (search_marketplace_skills(_query_first(params, "q") or "",
                        self.skills_workspace_path, provider=provider) if got.endswith("/search")
                        else trending_marketplace_skills(self.skills_workspace_path, provider=provider))
                except SkillsMarketplaceError as exc:
                    return _http_error(exc.status, exc.message)
                except Exception:
                    self._log.exception(err)
                    return _http_error(500, err)
                return _http_json_response(data)
            if got == "/api/webui/skills/trends":
                try:
                    return _http_json_response(await marketplace_skill_trends(_parse_query(request.path).get("id", [])))
                except Exception:
                    self._log.exception("skills.sh trend history lookup failed")
                    return _http_error(500, "skills.sh trend history lookup failed")
            if skill_match:
                name = unquote(skill_match.group(1))
                if not name or "/" in name or "\\" in name:
                    return _http_error(400, "invalid skill name")
                detail = await asyncio.to_thread(webui_skill_detail_payload, self.skills_workspace_path, name,
                    disabled_skills=set(self.disabled_skills))
                return _http_error(404, "skill not found") if detail is None else _http_json_response(detail, accept_encoding=ae)
            try:
                return _http_json_response(await self.sidebar_state.read(), accept_encoding=ae)
            except (OSError, ValueError):
                self._log.exception("failed to read webui sidebar state")
                return _http_error(500, "failed to read sidebar state")
        if got.startswith("/api/"):
            return _http_error(404, "API route not found")
        if self.static_dist_path is not None and (response := await asyncio.to_thread(self._serve_static, got,
                accept_encoding=_accept_encoding(request),
                if_none_match=_case_insensitive_header(request.headers, "If-None-Match"))) is not None:
            return response
        return connection.respond(404, "Not Found")

    def _allow_local_access(self, connection: Any, headers: Any) -> bool:
        if not (_is_loopback_host(self.config.host) and _is_local_browser_request(connection, headers)):
            return False
        try:
            origin = headers.get("Origin", "")
            return isinstance(origin, str) and (not origin or _is_loopback_host(urlsplit(origin).hostname or ""))
        except (MultipleValuesError, ValueError):
            return False

    async def _handle_bootstrap(self, connection: Any, request: Any, *, terminal_probe: bool = False) -> Response:
        secret = self.config.token_issue_secret.strip() or self.config.token.strip()
        is_local_browser = _is_local_browser_request(connection, request.headers)
        if not (is_proxy_authenticated := _is_trusted_proxy_authenticated_request(connection, request.headers, self.config)):
            if secret:
                if not _issue_route_secret_matches(request.headers, secret):
                    return _http_error(401, "Unauthorized")
            elif not is_local_browser:
                return _http_error(403, "bootstrap is localhost-only")
        if terminal_probe:
            return _http_json_response(self.gateway_identity(), extra_headers=_NO_STORE_HEADERS)
        terminal = self.gateway_identity(can_import_profile=self.allow_profile_import(connection, request.headers))
        token_fields: dict[str, Any] = {}
        if not is_proxy_authenticated:
            api_token_allowed = bool(secret) or is_local_browser
            if not self.tokens.can_issue(include_api_token=api_token_allowed):
                return _http_response(json.dumps({"error": "too many outstanding tokens"}).encode("utf-8"),
                    status=429, content_type="application/json; charset=utf-8", extra_headers=_NO_STORE_HEADERS)
            token_fields["token"] = self.tokens.issue_token(self.config.token_ttl_s, audience="webui")
            token_fields["expires_in"] = self.config.token_ttl_s
            if api_token_allowed:
                token_fields["api_token"] = self.tokens.issue_api_token(self.config.token_ttl_s)
        model_name = await asyncio.to_thread(_resolve_bootstrap_model_name, self.runtime_model_name,
            self.settings.config.path)
        return _http_json_response({**token_fields, "ws_path": _normalize_config_path(self.config.path),
            "ws_url": self._bootstrap_ws_url(request.headers), "limits": self.ingress.bootstrap_limits(
            max_frame_bytes=self.config.max_message_bytes), "model_name": model_name,
            "runtime_surface": self._runtime_surface, "runtime_capabilities": self._capabilities,
            "terminal": terminal}, extra_headers=_NO_STORE_HEADERS)

    def _bootstrap_ws_url(self, headers: Any) -> str:
        if self.config.public_ws_url:
            return self.config.public_ws_url
        host = _safe_host_header(_case_insensitive_header(headers, "Host")) or local_url_authority(
            self.config.host, self.config.port)
        proto = _case_insensitive_header(headers, "X-Forwarded-Proto").split(",", 1)[0].strip().lower()
        scheme = "wss" if proto in {"https", "wss"} or self.config.ssl_certfile.strip() else "ws"
        return f"{scheme}://{host}{_normalize_config_path(self.config.path)}"

    def _mcp_oauth_redirect_uri(self, headers: Any) -> str:
        from nanobot.agent.tools.mcp_oauth_contract import MCP_OAUTH_CALLBACK_PATH
        public_ws_url = urlsplit(self._bootstrap_ws_url(headers))
        scheme = "https" if public_ws_url.scheme == "wss" else "http"
        return urlunsplit((scheme, public_ws_url.netloc, MCP_OAUTH_CALLBACK_PATH, "", ""))

    def _is_private_session(self, key: str) -> bool:
        return self.session_manager is not None and self.session_manager.is_private(key) is True

    def _authorize_websocket_session(
        self, request: WsRequest, raw_key: str, *, allow_channel_history: bool = False) -> str | Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        decoded_key = _decode_api_key(raw_key)
        if decoded_key is None and allow_channel_history:
            try:
                candidate = unquote(raw_key, errors="strict")
            except UnicodeDecodeError:
                candidate = None
            decoded_key = candidate if candidate is not None and external_session_title(candidate) is not None else None
        if decoded_key is None:
            return _http_error(400, "invalid session key")
        if ((not is_webui_session_key(decoded_key) and not (allow_channel_history and external_session_title(decoded_key) is not None))
                or self._is_private_session(decoded_key)):
            return _http_error(404, "session not found")
        return decoded_key

    async def _dispatch_session_routes(self, request: WsRequest, got: str) -> Response | None:
        if m := _SESSION_PROMPTS_RE.fullmatch(got):
            return await self._project_session_history(
                request, m.group(1), self._handle_prompt_index_get, channel="prompts")
        if m := _SESSION_TRACE_DETAIL_RE.match(got):
            return await self._project_session_history(request, m.group(1), self._handle_webui_trace_detail_get)
        if m := _SESSION_WEBUI_THREAD_RE.match(got):
            return await self._handle_webui_thread_get_async(request, m.group(1))
        if m := _SESSION_CONTEXT_RE.match(got):
            return await self._handle_session_context_get(request, m.group(1))
        if m := _SESSION_FILE_PREVIEW_RE.match(got):
            return await asyncio.to_thread(self._handle_file_preview, request, m.group(1))
        if m := _SESSION_AUTOMATIONS_RE.match(got):
            def _automations() -> Response:
                if isinstance((decoded := self._authorize_websocket_session(request, m.group(1))), Response):
                    return decoded
                return _http_json_response(self.automation_routes.session_payload(decoded), accept_encoding=_accept_encoding(request))
            return await asyncio.to_thread(_automations)
        if m := _SESSION_SUBAGENT_TRACE_DETAIL_RE.fullmatch(got):
            loaded = await self._load_subagent_record(request, m.group(1), m.group(2))
            if isinstance(loaded, Response):
                return loaded
            child_key = loaded[1]["session_key"]
            return await self._project_session_history(
                request, child_key, self._handle_webui_trace_detail_get, authorized_key=child_key)
        if m := _SESSION_SUBAGENT_THREAD_RE.fullmatch(got):
            loaded = await self._load_subagent_record(request, m.group(1), m.group(2))
            if isinstance(loaded, Response):
                return loaded
            decoded_task_id, record = loaded
            child_key = record["session_key"]
            response = await self._handle_webui_thread_get_async(request, child_key, authorized_key=child_key)
            if response.status_code != 404:
                return response
            turn_id = f"subagent:{decoded_task_id}"
            base = {"chat_id": decoded_task_id, "turn_id": turn_id}
            events: list[dict[str, Any]] = [{**base, "event": "user_message", "turn_phase": "user",
                "starts_turn": True, "text": record["task_description"],
                "created_at_ms": int(record["created_at"] * 1000)}]
            if record["result"]:
                events.append({**base, "event": "message", "turn_phase": "answer", "text": record["result"],
                    "created_at_ms": int((record["completed_at"] or record["created_at"]) * 1000)})
            return _http_json_response({"schemaVersion": 3, "sessionKey": child_key, "projection": "events",
                "events": events, "active_turn_id": turn_id if record["state"] in {"queued", "running"} else None},
                accept_encoding=_accept_encoding(request), extra_headers=_NO_STORE_HEADERS)
        if m := _SESSION_SUBAGENTS_RE.match(got):
            if isinstance((decoded_key := self._authorize_websocket_session(request, m.group(1))), Response):
                return decoded_key
            if self.subagent_service is None:
                return _http_json_response({"tasks": []}, extra_headers=_NO_STORE_HEADERS)
            return _http_json_response({"tasks": await self.subagent_service.alist_for_parent(decoded_key)},
                accept_encoding=_accept_encoding(request), extra_headers=_NO_STORE_HEADERS)
        return None

    async def _handle_session_context_get(self, request: WsRequest, key: str) -> Response:
        if isinstance((decoded_key := self._authorize_websocket_session(request, key)), Response):
            return decoded_key
        if self.session_manager is None:
            return _http_error(503, "session manager unavailable")
        if (session := await asyncio.to_thread(self.session_manager.read_session_snapshot, decoded_key)) is None:
            return _http_error(404, "session not found")
        return _http_json_response(await asyncio.to_thread(session_context_payload, session))

    async def _handle_sessions_archive(self, payload: dict[str, Any]) -> MutationResult:
        keys, archived = payload.get("keys"), payload.get("archived")
        if not isinstance(archived, bool):
            return MutationResult.failure(400, "archived must be a boolean")
        if not (_is_string_list(keys) and all(
            (_API_KEY_RE.fullmatch(k) and webui_chat_id(k)) or external_session_title(k) is not None for k in keys)):
            return MutationResult.failure(400, "keys must be an array of conversation keys")
        if (manager := self.session_manager) is None:
            return MutationResult.failure(503, "session manager unavailable")
        if any(self._is_private_session(key) for key in keys):
            return MutationResult.failure(404, "session not found")
        channel_keys = {key for key in keys if not is_webui_session_key(key)}
        if channel_keys and not await manager.state.query_metadata(lambda rows: channel_keys.issubset(row["key"] for row in rows if manager.types.public_history(row["metadata"])),
            keys=list(channel_keys)):
            return MutationResult.failure(404, "session not found")
        await ensure_webui_archives_imported(manager.state)
        await manager.state.set_archived(keys, archived)
        return MutationResult.success({"ok": True})

    async def _handle_sessions_list(self, request: WsRequest) -> Response:
        if not self.check_api_token(request):
            return _http_error(401, "Unauthorized")
        if (manager := self.session_manager) is None:
            return _http_error(503, "session manager unavailable")
        query_params = parse_qs(urlsplit(request.path).query, keep_blank_values=True)
        if query_params.get("view") == ["workbench-keys"]:
            keys = self.workspaces.staged_chat_keys()
            keys.update(await manager.state.webui_history_keys(WEBUI_SESSION_STORAGE_PREFIX))
            return _http_json_response({"keys": sorted(keys)}, extra_headers=_NO_STORE_HEADERS)
        values = query_params.get("archived")
        if values is not None and values not in (["true"], ["false"]):
            return _http_error(400, "archived must be true or false")
        archived = None if values is None else values == ["true"]
        await ensure_webui_archives_imported(manager.state)
        accept_encoding = _accept_encoding(request)
        resolver = SessionHandleResolver(manager)
        runtimes = self._channel_runtime_status() if self._channel_runtime_status else {}
        enabled_platforms = {row["owner"] for row in runtimes.values() if row.get("enabled")}
        def render(handles: dict[str, SessionHandle], stored: list[dict[str, Any]]) -> Response:
            from nanobot.session.webui_turns import latest_live_websocket_turn
            cleaned: list[dict[str, Any]] = []
            default_scope: WorkspaceScope | None = None
            channel_scope: WorkspaceScope | None = None
            scopes: dict[str, WorkspaceScope] = {}
            for s in list_webui_sessions(manager, stored):
                if not isinstance((key := s.get("key")), str):
                    continue
                native = is_webui_session_key(key)
                channel_title = None if native else external_session_title(key)
                if not native and channel_title is None:
                    continue
                row = {k: v for k, v in s.items() if k != "path" and k not in WEBUI_SESSION_INDEX_INTERNAL_FIELDS}
                if channel_title is not None:
                    chat_id = channel_session_chat_id(key)
                    assert chat_id is not None
                    preview = channel_catalog_text(row["preview"], key, chat_id)
                    title = channel_catalog_text(row["title"], key, chat_id)
                    row.update(kind="channel", chat_id=chat_id, preview=preview, title=channel_title,
                        channel_platform_enabled=key.partition(":")[0].partition(".")[0] in enabled_platforms)
                    for label in (title, preview):
                        if not label or label == channel_title:
                            continue
                        if len(label) > WEBUI_TITLE_MAX_CHARS:
                            label = label[: WEBUI_TITLE_MAX_CHARS - 1].rstrip() + "…"
                        if safe_title := normalize_webui_title(label):
                            row["title"] = safe_title
                            break
                    channel_scope = channel_scope or self.workspaces.gateway_default_scope()
                    scope = channel_scope
                else:
                    chat_id = key.split(":", 1)[1]
                    default_scope = default_scope or self.workspaces.default_scope()
                    scope_present, raw_scope = indexed_workspace_scope(s)
                    if scope_present:
                        scope_key = json.dumps(raw_scope, ensure_ascii=False, sort_keys=True)
                        if (scope := scopes.get(scope_key)) is None:
                            scope = self.workspaces.scope_for_indexed_metadata(
                                raw_scope, scope_present=True, default_scope=default_scope)
                            scopes[scope_key] = scope
                    else:
                        scope = default_scope
                if (turn := latest_live_websocket_turn(chat_id)) is not None:
                    row["run_started_at"] = turn[0]
                row["workspace_scope"] = scope.payload()
                row["project_locked"] = True
                if (handle := handles.get(key)) is not None:
                    row["handle"] = handle.public_payload()
                if isinstance(parent_key := row.get("parent_session_key"), str) and (
                        parent_handle := handles.get(parent_key)) is not None:
                    row["parent_handle"] = parent_handle.name
                cleaned.append(row)
            return _http_json_response({"sessions": cleaned}, accept_encoding=accept_encoding)
        def snapshot(stored: list[dict[str, Any]], headers: list[dict[str, Any]]) -> Response | None:
            handles = resolver.handles_from_metadata(stored, headers=headers)
            return render(handles, stored) if handles is not None else None
        patterns = await asyncio.to_thread(session_catalog_key_patterns)
        if (response := await manager.state.query_webui_catalog(snapshot, archived=archived, key_patterns=patterns)) is not None:
            return response
        handles = await resolver.alist_all_by_key()
        return await manager.state.query_metadata(lambda stored: render(handles, stored), archived=archived, key_patterns=patterns)

    def _read_session_messages(self, key: str) -> list[dict[str, Any]] | None:
        session_data = self.session_manager.read_session_file(key) if self.session_manager is not None else None
        if not isinstance(raw := (session_data.get("messages") if isinstance(session_data, dict) else None), list):
            return None
        return [cast(dict[str, Any], m) for m in cast(list[Any], raw) if isinstance(m, dict)]

    def _read_session_version(self, key: str) -> tuple[str, int] | None:
        return self.session_manager.read_session_version(key) if self.session_manager is not None else None

    async def _project_session_history(self, request: WsRequest, key: str,
        project: _HistoryProjection[_ProjectionResult], *, channel: Literal["thread", "prompts"] | None = None,
        authorized_key: str | None = None) -> _ProjectionResult | Response:
        decoded: str | Response = (authorized_key if authorized_key is not None
            else self._authorize_websocket_session(request, key, allow_channel_history=channel is not None))
        if isinstance(decoded, Response):
            return decoded
        if (manager := self.session_manager) is None:
            return _http_error(503, "session manager unavailable")
        if channel is not None and (alias := channel_session_chat_id(decoded)) is not None:
            def _channel_history() -> Response:
                from nanobot.session.webui_turns import latest_live_websocket_turn
                query = _parse_query(request.path)
                if_none_match = _case_insensitive_header(request.headers, "If-None-Match")
                variant: dict[str, Any] = {"kind": channel, "gateway_instance": self.tokens.instance_id}
                if channel == "thread":
                    try:
                        page = ChannelHistoryPage.from_query(_query_first(query, "limit"), _query_first(query,
                            "before"), _query_first(query, "after"), _query_first(query, "direction"))
                    except ValueError as exc:
                        return _http_error(400, str(exc))
                    scope = self.workspaces.gateway_default_scope().payload()
                    media = ChannelHistoryMedia(self.media, alias, self.workspaces.restricted_default_scope())
                    started_at, active_turn_id = latest_live_websocket_turn(alias) or (None, None)
                    variant.update(page=(page.limit, page.before, page.after), workspace_scope=scope,
                        active_turn_id=active_turn_id, started_at=started_at)
                    def proj(generation: str, messages: Iterator[tuple[int, dict[str, Any]]]) -> dict[str, Any]:
                        return {**build_channel_thread(decoded, alias, generation, messages, page=page, media=media,
                            active_turn_id=active_turn_id, running=started_at is not None), "workspace_scope": scope}
                else:
                    def proj(generation: str, messages: Iterator[tuple[int, dict[str, Any]]]) -> dict[str, Any]:
                        return build_channel_prompt_index(decoded, alias, generation, messages)
                if (result := read_channel_history(manager, decoded, variant=variant, project=proj,
                        not_modified=lambda rev: _etag_matches(if_none_match, _quoted_etag(rev)))) is None:
                    return _http_error(404, "session not found")
                headers = [*_NO_STORE_HEADERS, ("ETag", _quoted_etag(result.revision))]
                if result.data is None:
                    return _http_response(b"", status=304, extra_headers=headers)
                result.data["revision"] = result.revision
                return _http_json_response(result.data, accept_encoding=_accept_encoding(request), extra_headers=headers)
            return await shield_and_drain(asyncio.to_thread(_channel_history))
        return await manager.state.project_history(
            decoded, lambda history: project(request, decoded, history=history))

    def _handle_prompt_index_get(self, request: WsRequest, decoded_key: str, *, history: HistoryReader) -> Response:
        from nanobot.webui.transcript import prompt_index_response, prompt_index_revision
        revision = prompt_index_revision(self._read_session_version(decoded_key), history=history)
        etag = _quoted_etag(revision) if revision else None
        if etag and _etag_matches(_case_insensitive_header(request.headers, "If-None-Match"), etag):
            return _http_response(b"", status=304, extra_headers=[*_NO_STORE_HEADERS, ("ETag", etag)])
        data = prompt_index_response(decoded_key, _query_first(_parse_query(request.path), "since"), history=history,
            session_messages_loader=lambda: self._read_session_messages(decoded_key),
            session_version_loader=lambda: self._read_session_version(decoded_key))
        headers = list(_NO_STORE_HEADERS)
        if response_revision := data.get("revision"):
            headers.append(("ETag", _quoted_etag(response_revision)))
        return _http_json_response(dict(data), accept_encoding=_accept_encoding(request), extra_headers=headers)

    async def _handle_webui_thread_get_async(self, request: WsRequest, key: str, *,
        authorized_key: str | None = None) -> Response:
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
        def project(req: WsRequest, k: str, *, history: HistoryReader) -> Response | _PreparedThreadResponse:
            return self._handle_webui_thread_get(req, k, history=history, diagnostics=diagnostics)
        try:
            prepared = await self._project_session_history(
                request, key, project, channel="thread", authorized_key=authorized_key)
            if isinstance(prepared, _PreparedThreadResponse):
                response = await asyncio.to_thread(_encode_thread_response, prepared.data,
                    graph_references=_query_first(_parse_query(request.path), "context_graph_encoding") == "references-v1",
                    accept_encoding=_accept_encoding(request), extra_headers=prepared.headers,
                    metrics=diagnostics.response)
                if prepared.cache_key is not None and response.status_code == 200:
                    cached_headers = [*prepared.headers, ("Vary", "Accept-Encoding")]
                    if response.headers.get("Content-Encoding") == "gzip":
                        cached_headers.append(("Content-Encoding", "gzip"))
                    body = bytes(response.body)
                    _THREAD_CACHE.put(prepared.cache_key, len(body), (body, cached_headers))
            else:
                response = prepared
        finally:
            active = False
            timer.cancel()
        diagnostics.total_ms = (time.perf_counter() - started) * 1000
        diagnostics.event_loop_lag_ms = max_lag_s * 1000
        stats = diagnostics.transcript
        if diagnostics.total_ms >= _SLOW_WEBUI_HTTP_LOG_MS or stats.capped_by_bytes or stats.capped_by_records:
            self._log.warning("webui thread replay session_hash={} status={} limit={} source_bytes={} " "parsed_records={} selected_bytes={} selected_records={} compacted_deltas={} " "capped_bytes={} capped_records={} truncated_turn={} replay_ms={} build_ms={} json_ms={} " "gzip_ms={} gzip={} response_bytes={} event_loop_lag_ms={} total_ms={}",
                diagnostics.session_hash or "unknown", response.status_code, stats.effective_limit,
                stats.source_bytes, stats.parsed_records, stats.selected_bytes, stats.selected_records,
                stats.compacted_delta_records, stats.capped_by_bytes, stats.capped_by_records,
                stats.truncated_oversized_turn, stats.replay_ms, round(diagnostics.build_ms, 1),
                round(diagnostics.response.json_encode_ms, 1), round(diagnostics.response.gzip_ms, 1),
                diagnostics.response.gzip_enabled, diagnostics.response.response_bytes,
                round(diagnostics.event_loop_lag_ms, 1), round(diagnostics.total_ms, 1))
        return response

    def _handle_webui_thread_get(self, request: WsRequest, decoded_key: str, *, history: HistoryReader,
        diagnostics: _WebUIThreadDiagnostics) -> Response | _PreparedThreadResponse:
        diagnostics.session_hash = hashlib.sha256(decoded_key.encode("utf-8")).hexdigest()[:12]
        scope = self.workspaces.scope_for_session_key(decoded_key)
        query = _parse_query(request.path)
        limit: int | None = None
        if (raw_limit := _query_first(query, "limit")) is not None and raw_limit.strip():
            try:
                limit = int(raw_limit)
            except ValueError:
                return _http_error(400, "invalid limit")
        direction = _query_first(query, "direction")
        if direction is not None and direction not in {"latest"}:
            return _http_error(400, "invalid direction")
        before = _query_first(query, "before")
        if (after := _query_first(query, "after")) is not None:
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
        active_turn_transcript_persistence_failed = websocket_turn_transcript_persistence_failed(chat_id)
        include_model_requests = _query_first(query, "include_model_requests") == "1"
        source_version = history.session_version
        scope_payload = scope.payload()
        revision = webui_transcript_revision(history=history,
            variant={"include_model_requests": include_model_requests, "context_graph_encoding": _query_first(query,
            "context_graph_encoding"), "active_turn_id": active_turn_id,
            "active_turn_started_at": active_turn_started_at,
            "active_turn_transcript_persistence_failed": active_turn_transcript_persistence_failed, "before": before,
            "after": after, "direction": direction, "gateway_instance": self.tokens.instance_id, "limit": limit,
            "session_version": source_version, "workspace_scope": scope_payload})
        thread_cache_key: _ThreadCacheKey | None = None
        if revision is not None:
            etag = _quoted_etag(revision)
            if _etag_matches(_case_insensitive_header(request.headers, "If-None-Match"), etag):
                return _http_response(b"", status=304, extra_headers=[*_NO_STORE_HEADERS, ("ETag", etag)])
            if active_turn_id is None and build_webui_thread_response is _DEFAULT_BUILD_WEBUI_THREAD_RESPONSE:
                from nanobot.webui.transcript import transcript_page_budget
                max_page_records, max_page_bytes = transcript_page_budget()
                thread_cache_key = (str(history.storage_path), revision,
                    _accepts_gzip(_accept_encoding(request)), max_page_records, max_page_bytes)
                if (cached_entry := _THREAD_CACHE.get(thread_cache_key)) is not None:
                    return _http_response(cached_entry[0], status=200,
                        content_type="application/json; charset=utf-8", extra_headers=cached_entry[1])
        build_started = time.perf_counter()
        data = build_webui_thread_response(
            decoded_key, history=history, include_model_requests=include_model_requests,
            augment_user_media=lambda paths, local: self.media.augment_transcript_user_media(paths, local, session_key=decoded_key),
            augment_assistant_media=lambda paths, urls: self.media.augment_transcript_media(paths, urls, session_key=decoded_key),
            augment_assistant_text=self.media.rewrite_local_markdown_images,
            session_messages_loader=lambda: self._read_session_messages(decoded_key),
            session_version_loader=lambda: source_version, active_turn_started_at=active_turn_started_at,
            active_turn_id=active_turn_id, active_turn_transcript_persistence_failed=(
            active_turn_transcript_persistence_failed), limit=limit, before=before, after=after,
            stats=diagnostics.transcript)
        diagnostics.build_ms = (time.perf_counter() - build_started) * 1000
        if data is None:
            return _http_error(404, "webui thread not found")
        data["workspace_scope"] = scope_payload
        response_headers = list(_NO_STORE_HEADERS)
        if revision is not None:
            response_headers.append(("ETag", _quoted_etag(revision)))
            data["revision"] = revision
        return _PreparedThreadResponse(data=data, headers=response_headers, cache_key=thread_cache_key)

    def _handle_webui_trace_detail_get(self, request: WsRequest, decoded_key: str, *, history: HistoryReader) -> Response:
        if not (detail_ref := _query_first(_parse_query(request.path), "ref")):
            return _http_error(400, "missing trace detail ref")
        if (data := build_webui_trace_detail_response(detail_ref, history=history)) is None:
            return _http_error(404, "trace detail not found")
        return _http_json_response(data, accept_encoding=_accept_encoding(request), extra_headers=_NO_STORE_HEADERS)

    def _handle_file_preview(self, request: WsRequest, key: str) -> Response:
        if isinstance((decoded_key := self._authorize_websocket_session(request, key)), Response):
            return decoded_key
        query = _parse_query(request.path)
        path, is_probe, metadata_only = (
            _query_first(query, "path"), _query_first(query, "probe") == "1", _query_first(query, "metadata") == "1")
        try:
            scope = self.workspaces.scope_for_session_key(decoded_key)
            fn = file_reference_payload if metadata_only else (
                file_preview_availability_payload if is_probe else file_preview_payload)
            payload = fn(path, scope=scope)
        except WebUIFilePreviewError as e:
            return (_http_json_response({"available": False}, extra_headers=_NO_STORE_HEADERS)
                if is_probe and not metadata_only and e.status in {400, 403, 404, 413, 415}
                else _http_error(e.status, e.message))
        return _http_json_response(payload, accept_encoding=_accept_encoding(request), extra_headers=_NO_STORE_HEADERS)

    async def _load_subagent_record(self, request: WsRequest, key: str, task_id: str) -> tuple[str, Any] | Response:
        from nanobot.agent.subagent import SubagentControlError
        if isinstance((session_key := self._authorize_websocket_session(request, key)), Response):
            return session_key
        if (decoded_task_id := _decode_api_key(task_id)) is None:
            return _http_error(400, "invalid task key")
        if self.subagent_service is None:
            return _http_error(503, "subagent service unavailable")
        try:
            return decoded_task_id, await self.subagent_service.aget(decoded_task_id, session_key)
        except SubagentControlError:
            return _http_error(404, "task unavailable")

    def _validate_subagent_mutation_target(self, payload: dict[str, Any]) -> tuple[str, str] | MutationResult:
        parent_key = payload.get("session_key") or payload.get("parent_session_key")
        task_id = payload.get("task_id")
        if not isinstance(parent_key, str) or _API_KEY_RE.fullmatch(parent_key) is None:
            return MutationResult.failure(400, "invalid session_key")
        if not is_webui_session_key(parent_key) or self._is_private_session(parent_key):
            return MutationResult.failure(404, "session not found")
        if not isinstance(task_id, str) or not task_id.strip() or len(task_id) > 128:
            return MutationResult.failure(400, "invalid task_id")
        return parent_key, task_id.strip()

    async def _handle_subagent_mutation(self, payload: dict[str, Any], *, promote: bool) -> MutationResult:
        from nanobot.agent.subagent import SubagentControlError
        if isinstance((validated := self._validate_subagent_mutation_target(payload)), MutationResult):
            return validated
        if self.subagent_service is None or (promote and self.session_manager is None):
            return MutationResult.failure(503, "subagent service unavailable")
        parent_key, task_id = validated
        try:
            if promote:
                assert self.session_manager is not None
                scope = await self.workspaces.async_scope_for_session_key(parent_key)
                promoted_key, task = await self.subagent_service.promote(
                    task_id, parent_key, workspace_scope_metadata=scope.metadata())
                await SessionHandleResolver(self.session_manager).ahandle_for_session(promoted_key)
                return MutationResult.success({"chat_id": promoted_key.split(":", 1)[1],
                    "session_key": promoted_key, "parent_session_key": parent_key, "task": task})
            return MutationResult.success({"task": await self.subagent_service.cancel(task_id, parent_key)})
        except SubagentControlError as exc:
            return MutationResult.failure(404 if str(exc) == "task unavailable" else 409, str(exc))

    async def _handle_session_delete(self, _connection: Any, _headers: Any, payload: dict[str, Any],
        params: MutationParams) -> MutationResult:
        key = payload.get("key")
        if not isinstance(key, str) or not key.strip():
            return MutationResult.failure(400, "missing session key")
        if self.session_manager is None:
            return MutationResult.failure(503, "session manager unavailable")
        if _API_KEY_RE.fullmatch(key) is None:
            return MutationResult.failure(400, "invalid session key")
        if not is_webui_session_key(key) or self._is_private_session(key):
            return MutationResult.failure(404, "session not found")
        confirmed_ids = params.values.get("confirmed_automation_ids", [])
        if not _is_string_list(confirmed_ids):
            return MutationResult.failure(400, "invalid confirmed automation IDs")
        automation_jobs = self.automation_routes.session_jobs(key)
        if not {job.id for job in automation_jobs}.issubset(confirmed_ids):
            return MutationResult.success({"deleted": False, "blocked_by_automations": True,
                "automations": serialize_automation_jobs(automation_jobs)})
        await ensure_webui_archives_imported(self.session_manager.state)
        await self.automation_routes.remove_session_jobs(automation_jobs)
        draft_deleted = self.workspaces.discard_draft_scope(key)
        if self.discard_session is not None:
            await self.discard_session(key)
        return MutationResult.success({"deleted": bool(draft_deleted or await self.session_manager.state.delete(key))})

    def _handle_media_fetch(self, sig: str, payload: str, request: WsRequest | None = None) -> Response:
        return self.media.serve_signed_media(sig, payload, request=request,
            scope_for_session=self._media_scope_for_session)

    def _media_scope_for_session(self, reference: str) -> WorkspaceScope | None:
        if (key := channel_session_key(reference)) is None:
            return self.workspaces.existing_scope_for_session_key(reference)
        return (self.workspaces.restricted_default_scope()
            if self.session_manager is not None and has_public_channel_history(self.session_manager, key) else None)

    def _handle_workspace_mutation(self, payload: dict[str, Any], *, favorite: bool) -> MutationResult:
        try:
            if favorite:
                return MutationResult.success({
                    "favorite_projects": self.workspaces.set_favorite_project(payload.get("path"), payload.get("pinned"))})
            return MutationResult.success(self.workspaces.resolve_project(payload.get("path")))
        except WorkspaceScopeError as exc:
            return MutationResult.failure(exc.status, exc.message)
        except OSError:
            return MutationResult.failure(500, "could not save favorite folders")

    async def _load_webui_skills(self) -> dict[str, Any]:
        return await asyncio.to_thread(webui_skills_payload, self.skills_workspace_path,
            disabled_skills=set(self.disabled_skills))

    async def _handle_webui_skill_install(self, connection: Any, headers: Any, params: MutationParams,
        ) -> MutationResult:
        def _allow_install() -> bool:
            if _is_local_browser_request(connection, headers):
                return True
            try:
                return bool(self.settings.config.load().tools.webui_allow_remote_package_install)
            except Exception:
                self._log.exception("failed to load remote package install policy")
                return False
        if not await asyncio.to_thread(_allow_install):
            return MutationResult.failure(403, "remote skill installation is disabled")
        if self._skill_install_lock.locked():
            return MutationResult.failure(409, "another skill installation is already in progress")
        async with self._skill_install_lock:
            try:
                action = await install_marketplace_skill(_mutation_text(params, "source") or "",
                    _mutation_text(params, "skill") or "", self.skills_workspace_path, provider=_mutation_text(params,
                    "provider") or "skills_sh", version=_mutation_text(params, "version") or "")
            except SkillsMarketplaceError as exc:
                return MutationResult.failure(exc.status, exc.message)
            except Exception:
                self._log.exception("skill installation failed")
                return MutationResult.failure(500, "skill installation failed")
        return MutationResult.success({**(await self._load_webui_skills()), "last_action": action})

    async def _run_skill_config_mutation(self, fn: Callable[[Path], dict[str, Any]]) -> MutationResult:
        try:
            action = await asyncio.to_thread(self.settings.config.run_serialized, fn)
        except SkillManagementError as exc:
            return MutationResult.failure(exc.status, exc.message)
        if self.skill_state_action is not None:
            self.skill_state_action(set(self.disabled_skills))
        return MutationResult.success({**(await self._load_webui_skills()), "last_action": action})

    async def _handle_webui_skill_update(self, params: MutationParams) -> MutationResult:
        name = _mutation_text(params, "name") or ""
        if isinstance((raw_enabled := params.values.get("enabled")), bool):
            enabled = raw_enabled
        elif isinstance(raw_enabled, str) and raw_enabled.lower() in {"true", "false"}:
            enabled = raw_enabled.lower() == "true"
        else:
            return MutationResult.failure(400, "enabled must be true or false")
        return await self._run_skill_config_mutation(lambda config_path: set_webui_skill_enabled(self.skills_workspace_path,
            name, enabled=enabled, disabled_skills=self.disabled_skills, config_path=config_path))

    async def _handle_webui_skill_delete(self, connection: Any, headers: Any, params: MutationParams,
        ) -> MutationResult:
        if not _is_local_browser_request(connection, headers):
            return MutationResult.failure(403, "remote skill deletion is disabled")
        name = _mutation_text(params, "name") or ""
        return await self._run_skill_config_mutation(lambda config_path: delete_webui_skill(
            self.skills_workspace_path, name, disabled_skills=self.disabled_skills, config_path=config_path))

    async def _handle_webui_sidebar_state_update(self, payload: dict[str, Any]) -> MutationResult:
        if (state_value := payload.get("state")) is None:
            return MutationResult.failure(400, "missing state")
        if not isinstance(state_value, dict):
            return MutationResult.failure(400, "state must be an object")
        try:
            return MutationResult.success(await self.sidebar_state.write(cast(dict[str, Any], state_value)))
        except ValueError as e:
            return MutationResult.failure(400, str(e))
        except OSError:
            self._log.exception("failed to write webui sidebar state")
            return MutationResult.failure(500, "failed to write sidebar state")

    def _serve_static(self, request_path: str, *, accept_encoding: str = "", if_none_match: str = "",
        ) -> Response | None:
        assert self.static_dist_path is not None
        rel = request_path.lstrip("/") or "index.html"
        if ".." in rel.split("/") or rel.startswith("/"):
            return _http_error(403, "Forbidden")
        candidate = (self.static_dist_path / rel).resolve()
        try:
            candidate.relative_to(self.static_dist_path)
        except ValueError:
            return _http_error(403, "Forbidden")
        if not candidate.is_file():
            index = self.static_dist_path / "index.html"
            if not index.is_file():
                return None
            candidate = index
        ctype = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        utf8_text = ctype.startswith("text/") or ctype in {"application/javascript", "application/json"}
        response_path = candidate
        extra_headers: list[tuple[str, str]] = []
        if utf8_text or ctype == "image/svg+xml":
            extra_headers.append(("Vary", "Accept-Encoding"))
            gzip_candidate = candidate.with_name(f"{candidate.name}.gz")
            if _accepts_gzip(accept_encoding) and gzip_candidate.is_file():
                response_path = gzip_candidate
                extra_headers.append(("Content-Encoding", "gzip"))
        try:
            stat = response_path.stat()
            etag = f'W/"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
            cache = "no-cache" if candidate.name == "index.html" else "public, max-age=31536000, immutable"
            extra_headers.append(("ETag", etag))
            content_type = f"{ctype}; charset=utf-8" if utf8_text else ctype
            if if_none_match and _etag_matches(if_none_match, etag):
                return _http_response(b"", status=304, content_type=content_type,
                    extra_headers=[("Cache-Control", cache), *extra_headers])
            cache_key = (str(response_path), stat.st_mtime_ns, stat.st_size)
            if (body := _STATIC_CACHE.get(cache_key)) is None:
                body = response_path.read_bytes()
                _STATIC_CACHE.put(cache_key, len(body), body, overwrite=False)
        except OSError as e:
            self._log.warning("static: failed to read {}: {}", response_path, e)
            return _http_error(500, "Internal Server Error")
        return _http_response(body, status=200, content_type=content_type,
            extra_headers=[("Cache-Control", cache), *extra_headers])
    _DIRECT_MUTATIONS: ClassVar[dict[str, _WebUIDirectMutation]] = {"sessions.archive": _WebUIDirectMutation(None,
        lambda self, _conn, _hdrs, payload, _params: self._handle_sessions_archive(payload)),
        "session.delete": _WebUIDirectMutation(None, _handle_session_delete),
        "subagent.promote": _WebUIDirectMutation("/api/webui/subagents/promote", lambda self, _conn, _hdrs, payload,
        _params: self._handle_subagent_mutation(payload, promote=True)),
        "subagent.cancel": _WebUIDirectMutation("/api/webui/subagents/cancel", lambda self, _conn, _hdrs, payload,
        _params: self._handle_subagent_mutation(payload, promote=False)),
        "skill.install": _WebUIDirectMutation("/api/webui/skills/install", lambda self, conn, hdrs, _payload,
        params: self._handle_webui_skill_install(conn, hdrs, params)),
        "skill.update": _WebUIDirectMutation("/api/webui/skills/update", lambda self, _conn, _hdrs, _payload,
        params: self._handle_webui_skill_update(params)),
        "skill.delete": _WebUIDirectMutation("/api/webui/skills/delete", lambda self, conn, hdrs, _payload,
        params: self._handle_webui_skill_delete(conn, hdrs, params)),
        "sidebar.update": _WebUIDirectMutation("/api/webui/sidebar-state/update", lambda self, _conn, _hdrs, payload,
        _params: self._handle_webui_sidebar_state_update(payload)),
        "workspace.favorite": _WebUIDirectMutation("/api/workspaces/favorite", lambda self, _conn, _hdrs, payload,
        _params: asyncio.to_thread(self._handle_workspace_mutation, payload, favorite=True)),
        "workspace.resolve_project": _WebUIDirectMutation("/api/workspaces/resolve-project", lambda self, _conn,
        _hdrs, payload, _params: asyncio.to_thread(self._handle_workspace_mutation, payload, favorite=False))}
    _STATIC_MUTATION_PATHS: ClassVar[frozenset[str]] = frozenset({*(f"/api/webui/automations/{op.replace('_', '-')}" for op in _AUTOMATION_MUTATION_ACTIONS),
        *(f"/api/webui/recovery/{op}" for op in _RECOVERY_MUTATION_ACTIONS),
        *(f"/api/webui/star-prompt/{op}" for op in _STAR_PROMPT_MUTATION_ACTIONS),
        *(route.http_path for route in _DIRECT_MUTATIONS.values() if route.http_path is not None)})

def _is_string_list(value: object) -> TypeGuard[list[str]]:
    return isinstance(value, list) and all(isinstance(item, str) for item in cast(list[object], value))
