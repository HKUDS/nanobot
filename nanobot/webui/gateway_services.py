from __future__ import annotations

from collections.abc import Awaitable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from loguru import logger as default_logger

from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.bus.events import InboundMessage
from nanobot.channels.websocket.attachment_http import AttachmentHTTP
from nanobot.channels.websocket.attachment_store import AttachmentStore
from nanobot.config.loader import get_config_path
from nanobot.config.paths import get_media_dir
from nanobot.webui.automation_routes import WebUIAutomationRoutes
from nanobot.webui.gateway_endpoint import WebUIGatewayEndpoint
from nanobot.webui.gateway_tokens import GatewayTokenStore
from nanobot.webui.ingress_policy import DEFAULT_WEBUI_INGRESS_POLICY, WebUIIngressPolicy
from nanobot.webui.link_preview import LINK_PREVIEW_PATH, LinkPreviewHTTP
from nanobot.webui.media_gateway import WebUIMediaGateway
from nanobot.webui.plugin_jobs_api import WebUIPluginJobsService
from nanobot.webui.plugin_views_api import (
    PluginWebUIRuntimeDispatcher,
    WebUIPluginViewsService,
    is_plugin_view_body_path,
)
from nanobot.webui.session_projection import WebUISessionProjection
from nanobot.webui.session_search import SESSION_SEARCH_PATH, SessionSearchHTTP
from nanobot.webui.settings_services import WebUISettingsServices
from nanobot.webui.temporary_chats import WebUITemporaryChats
from nanobot.webui.transcript import WebUITranscriptRecorder
from nanobot.webui.workspaces import WebUIWorkspaceController
from nanobot.webui.ws_http import GatewayHTTPHandler

if TYPE_CHECKING:
    from aiohttp import web

    from nanobot.agent.subagent import SubagentService
    from nanobot.bus.queue import MessageBus
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.cron.service import CronService
    from nanobot.plugins.jobs import PluginJobService
    from nanobot.session.automation_spec import PendingAutomationLookup
    from nanobot.session.manager import SessionManager
    from nanobot.triggers.local_store import LocalTriggerStore
    from nanobot.webui.settings_apply import SettingsApplyState


EnqueueIfIdle = Callable[[InboundMessage, Callable[[], Awaitable[bool]]], Awaitable[bool]]


@dataclass(frozen=True)
class GatewayServices:
    http: GatewayHTTPHandler
    endpoint: WebUIGatewayEndpoint
    settings: WebUISettingsServices
    tokens: GatewayTokenStore
    media: WebUIMediaGateway
    uploads: AttachmentHTTP
    link_previews: LinkPreviewHTTP
    session_search: SessionSearchHTTP
    ingress: WebUIIngressPolicy
    transcripts: WebUITranscriptRecorder
    workspaces: WebUIWorkspaceController
    temporary_chats: WebUITemporaryChats
    session_projection: WebUISessionProjection
    session_manager: SessionManager | None
    cron_service: CronService | None
    local_trigger_store: LocalTriggerStore | None
    pending_automations_for_session: PendingAutomationLookup | None
    subagent_service: SubagentService | None = None
    plugin_views: WebUIPluginViewsService | None = None
    plugin_jobs: WebUIPluginJobsService | None = None
    enqueue_if_idle: EnqueueIfIdle | None = None

    async def handle_body_request(self, request: web.BaseRequest) -> web.StreamResponse:
        if request.raw_path == SESSION_SEARCH_PATH:
            return await self.session_search.handle(request)
        if request.raw_path == LINK_PREVIEW_PATH:
            return await self.link_previews.handle(request)
        if self.plugin_views is not None and is_plugin_view_body_path(request.raw_path):
            return await self.plugin_views.handle_post(request)
        return await self.uploads.handle(request)


def build_gateway_services(
    *,
    config: WebSocketConfig,
    bus: MessageBus,
    session_manager: SessionManager | None,
    static_dist_path: Path | None,
    workspace_path: Path,
    default_restrict_to_workspace: bool,
    config_path: Path | None = None,
    runtime_model_name: Callable[[], str | None] | None,
    refresh_runtime_config: Callable[[], None] | None = None,
    apply_state: SettingsApplyState | None = None,
    runtime_surface: str,
    runtime_capabilities_overrides: dict[str, Any] | None,
    disabled_skills: set[str] | None = None,
    cron_service: CronService | None = None,
    local_trigger_store: LocalTriggerStore | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None,
    channel_feature_action: Callable[..., Any] | None = None,
    channel_runtime_status: Callable[[], dict[str, Any]] | None = None,
    mcp_runtime_snapshot: Callable[[], MCPRuntimeSnapshot] | None = None,
    mcp_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
    mcp_apply_proxy: Callable[[str, str], None] | None = None,
    image_generation_reload: Callable[[], Awaitable[dict[str, Any]]] | None = None,
    skill_state_action: Callable[[set[str]], None] | None = None,
    recovery_action: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
    request_gateway_stop: Callable[[], None] | None = None,
    discard_session: Callable[[str], Awaitable[None]] | None = None,
    subagent_service: SubagentService | None = None,
    runtime_extensions: PluginWebUIRuntimeDispatcher | None = None,
    plugin_jobs: PluginJobService | None = None,
    enqueue_if_idle: EnqueueIfIdle | None = None,
    logger: Any = default_logger,
) -> GatewayServices:
    settings = WebUISettingsServices.create(
        config_path or get_config_path(),
        rename_model_preset=(
            session_manager.rename_model_preset
            if session_manager is not None
            else None
        ),
        refresh_runtime_config=refresh_runtime_config,
        apply_state=apply_state,
    )

    def resolve_link_preview_proxy() -> str | None:
        config = settings.config.load()
        return config.network.resolve_proxy(config.tools.web.use_proxy)

    tokens = GatewayTokenStore()
    ingress = DEFAULT_WEBUI_INGRESS_POLICY
    minimum_frame_bytes = ingress.minimum_full_policy_frame_bytes()
    if config.max_message_bytes < minimum_frame_bytes:
        logger.warning(
            "WebSocket maxMessageBytes={} is below the WebUI ingress policy capacity={}; "
            "policy-valid messages may still hit the transport frame guard",
            config.max_message_bytes,
            minimum_frame_bytes,
        )
    uploads = AttachmentHTTP(AttachmentStore(
        get_media_dir("websocket"), limits=ingress.attachments,
    ))
    transcripts = WebUITranscriptRecorder(session_manager, log=logger)
    workspaces = WebUIWorkspaceController(
        session_manager=session_manager,
        default_workspace=workspace_path,
        default_restrict_to_workspace=default_restrict_to_workspace,
    )
    media = WebUIMediaGateway(
        workspace_path=workspace_path,
        logger=logger,
        scope_for_session=workspaces.existing_scope_for_session_key,
    )
    temporary_chats = WebUITemporaryChats(
        bus=bus,
        session_manager=session_manager,
        workspaces=workspaces,
        logger=logger,
    )
    session_projection = WebUISessionProjection(session_manager, log=logger)
    plugin_views = WebUIPluginViewsService(
        settings=settings,
        tokens=tokens,
        ws_config=config,
        runtime_extensions=runtime_extensions,
    )
    plugin_jobs_api = WebUIPluginJobsService(jobs=plugin_jobs)
    http = GatewayHTTPHandler(
        config=config,
        session_manager=session_manager,
        static_dist_path=static_dist_path,
        runtime_model_name=runtime_model_name,
        runtime_surface=runtime_surface,
        runtime_capabilities_overrides=runtime_capabilities_overrides,
        bus=bus,
        tokens=tokens,
        media=media,
        ingress=ingress,
        workspaces=workspaces,
        settings=settings,
        skills_workspace_path=workspace_path,
        disabled_skills=disabled_skills,
        automation_routes=WebUIAutomationRoutes(
            session_manager=session_manager,
            workspaces=workspaces,
            cron_service=cron_service,
            local_trigger_store=local_trigger_store,
            pending_automations_for_session=pending_automations_for_session,
            channel_runtime_status=channel_runtime_status,
            log=logger,
        ),
        channel_feature_action=channel_feature_action,
        channel_runtime_status=channel_runtime_status,
        mcp_runtime_snapshot=mcp_runtime_snapshot,
        plugin_runtime_snapshot=(
            (lambda: frozenset(runtime_extensions.active_names))
            if runtime_extensions is not None
            else None
        ),
        mcp_reload=mcp_reload,
        mcp_apply_proxy=mcp_apply_proxy,
        image_generation_reload=image_generation_reload,
        skill_state_action=skill_state_action,
        recovery_action=recovery_action,
        request_gateway_stop=request_gateway_stop,
        discard_session=discard_session,
        subagent_service=subagent_service,
        plugin_views=plugin_views,
        plugin_jobs=plugin_jobs_api,
        log=logger,
    )
    endpoint = WebUIGatewayEndpoint(config=config, http=http, tokens=tokens)
    return GatewayServices(
        http=http,
        endpoint=endpoint,
        settings=settings,
        tokens=tokens,
        media=media,
        uploads=uploads,
        link_previews=LinkPreviewHTTP(tokens, config, resolve_link_preview_proxy),
        session_search=SessionSearchHTTP(tokens, config, session_manager),
        ingress=ingress,
        transcripts=transcripts,
        workspaces=workspaces,
        temporary_chats=temporary_chats,
        session_projection=session_projection,
        session_manager=session_manager,
        cron_service=cron_service,
        local_trigger_store=local_trigger_store,
        pending_automations_for_session=pending_automations_for_session,
        subagent_service=subagent_service,
        plugin_views=plugin_views,
        plugin_jobs=plugin_jobs_api,
        enqueue_if_idle=enqueue_if_idle,
    )
