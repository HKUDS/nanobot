from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import re
import time
import uuid
import weakref
from collections.abc import Awaitable, Callable
from contextlib import nullcontext
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol, cast

from loguru import logger
from websockets.asyncio.server import ServerConnection

from nanobot.bus.events import (
    INBOUND_META_LOCAL_MEDIA,
    INBOUND_META_MODEL_CONTROL,
    INBOUND_META_MODEL_OPTIONS,
    INBOUND_META_TRIGGER_CONTROL,
    INBOUND_META_USER_SHELL,
)
from nanobot.channels.websocket.attachment_policy import validate_attachment_batch
from nanobot.channels.websocket.attachment_store import AttachmentUploadError
from nanobot.command.application import builtin_command_starts_agent_turn
from nanobot.command.builtin import CHAT_UI_COMMAND_REPLACEMENTS, USER_SHELL_COMMAND
from nanobot.command.router import normalize_command_text
from nanobot.providers.model_options import ModelOptions, ModelOptionsPayload
from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_INPUT_META,
    WEBUI_QUOTE_METADATA,
    RuntimeContextBlock,
    normalize_webui_quote,
    webui_quote_runtime_context,
)
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScopeError,
)
from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
from nanobot.session.state import EditError
from nanobot.session.webui_turns import (
    clear_websocket_turn_if_current,
    clear_websocket_turns,
    latest_live_websocket_turn,
    live_websocket_turns,
    register_queued_websocket_turn_if_idle,
)
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.helpers import safe_filename
from nanobot.utils.prompt_templates import render_template
from nanobot.webui.active_dialogue_feed import ActiveDialogueFeed
from nanobot.webui.attachments import inspect_local_attachment
from nanobot.webui.cli_apps_api import normalize_cli_app_mentions
from nanobot.webui.file_preview import (
    WebUIFilePreviewError,
    file_preview_availability_payload,
    file_preview_payload,
    file_reference_payload,
)
from nanobot.webui.forking import handle_webui_fork_chat
from nanobot.webui.gateway_services import GatewayServices
from nanobot.webui.mcp_presets_api import normalize_mcp_preset_mentions
from nanobot.webui.message_edit import edit_webui_message
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_RESTART_CONTROL_METADATA_KEY,
    WEBUI_SESSION_TOOLS_METADATA_KEY,
    WEBUI_SYSTEM_COMMAND_TURN_PREFIX,
)
from nanobot.webui.session_access import (
    SessionMention,
    WebuiSessionAccess,
    session_mentions_runtime_context,
)
from nanobot.webui.session_identity import (
    channel_session_key,
    is_channel_chat_reference,
    is_valid_webui_chat_id,
    webui_session_key,
)
from nanobot.webui.temporary_chats import TemporaryChatError
from nanobot.webui.transcription_ws import webui_transcription_event

if TYPE_CHECKING:
    from nanobot.webui.outbound_delivery import WebUIOutboundDelivery

_WEBUI_REQUEST_CACHE_TTL_S = 5 * 60.0
_WEBUI_REQUEST_CACHE_MAX = 256
_WEBUI_REQUEST_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,128}")


@dataclass(frozen=True)
class WebUIRequestResult:
    result: Any = None
    status: int | None = None
    message: str | None = None
    on_sent: Callable[[], None] | None = None


@dataclass
class WebUIRequestOperation:
    action: str
    payload_digest: bytes
    task: asyncio.Task[WebUIRequestResult]
    completed_at: float | None = None


class WebUICommandTransport(Protocol):
    """Typed transport capabilities consumed by WebUI command orchestration."""

    def is_allowed(self, sender_id: str) -> bool: ...

    def webui_subscribers(self, chat_id: str) -> tuple[ServerConnection, ...]: ...

    def webui_connection_chats(self, connection: ServerConnection) -> tuple[str, ...]: ...

    def webui_attach(self, connection: ServerConnection, chat_id: str) -> None: ...

    def webui_detach(self, connection: ServerConnection, chat_id: str) -> None: ...

    def webui_clear_connection_default(self, connection: ServerConnection) -> None: ...

    async def webui_send_event(
        self,
        connection: ServerConnection,
        event: str,
        **fields: Any,
    ) -> None: ...

    async def webui_send_raw(
        self,
        connection: ServerConnection,
        raw: str,
        *,
        label: str = "",
        on_sent: Callable[[], None] | None = None,
    ) -> None: ...

    async def webui_dispatch_message(
        self,
        *,
        sender_id: str,
        chat_id: str,
        content: str,
        media: list[str] | None,
        metadata: dict[str, Any],
        is_dm: bool,
        require_existing_session: bool,
        session_generation: str | None,
        session_key: str | None = None,
    ) -> None: ...


class WebUICommandRouter:
    """Own WebUI command semantics while a transport host owns raw connections."""

    def __init__(
        self, transport: WebUICommandTransport, gateway: GatewayServices, *, outbound: WebUIOutboundDelivery,
        dialogues: ActiveDialogueFeed,
    ) -> None:
        self._transport = transport
        self._outbound = outbound
        self.gateway = gateway
        self._http_router = gateway.http
        self._media = gateway.media
        self._uploads = gateway.uploads
        self._ingress = gateway.ingress
        self._transcripts = gateway.transcripts
        self._workspaces = gateway.workspaces
        self._temporary_chats = gateway.temporary_chats
        self._session_projection = gateway.session_projection
        self._webui_connections = gateway.endpoint.webui_connections
        self._dialogues = dialogues
        self._session_access = (
            WebuiSessionAccess(gateway.session_manager)
            if gateway.session_manager is not None
            else None
        )
        self.request_tasks: dict[
            tuple[ServerConnection, str],
            asyncio.Task[None],
        ] = {}
        self.request_operations: dict[str, WebUIRequestOperation] = {}
        self.request_locks: dict[ServerConnection, asyncio.Lock] = {}
        self._background_lock = asyncio.Lock()
        self._accepted_messages: dict[tuple[str, str], float] = {}
        self._message_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()

    async def _channel_generation(self, key: str) -> str | None:
        sessions = self.gateway.session_manager
        if sessions is None:
            return None
        header = await sessions.state.read_header(key)
        if header is None or not header.policy.persist or not sessions.types.public_history(header.metadata):
            return None
        return header.generation

    async def _is_private_webui_session(self, key: str) -> bool:
        sessions = self.gateway.session_manager
        if sessions is None:
            return False
        state = getattr(sessions, "state", None)
        checker = getattr(state, "is_private", None)
        if inspect.iscoroutinefunction(checker):
            return (await checker(key)) is True
        return sessions.is_private(key) is True

    def workspace_project_selection_available(self, connection: ServerConnection) -> bool:
        return connection in self._webui_connections

    async def send_webui_protocol_error(
        self,
        connection: ServerConnection,
        detail: str,
        *,
        request_id: str | None = None,
    ) -> None:
        await self._transport.webui_send_event(
            connection, "error", detail=detail,
            **({"request_id": request_id} if request_id is not None else {}),
        )

    async def attach_webui_fork(
        self,
        connection: ServerConnection,
        *,
        fork_id: str,
        fork_key: str,
        request_id: str | None = None,
    ) -> None:
        scope = await self._workspaces.async_scope_for_session_key(fork_key)
        self._transport.webui_attach(connection, fork_id)
        await self._transport.webui_send_event(
            connection,
            "attached",
            chat_id=fork_id,
            **({"request_id": request_id} if request_id is not None else {}),
            **(await self._session_projection.attach_fields(fork_key)),
        )
        await self._transport.webui_send_event(
            connection,
            "session_updated",
            chat_id=fork_id,
            scope="metadata",
            workspace_scope=scope.payload(),
        )
        await self._outbound.hydrate(fork_id)

    async def invalidate_history(self, chat_id: str) -> None:
        self._outbound.discard(chat_id)
        for connection in self._transport.webui_subscribers(chat_id):
            await self._transport.webui_send_event(connection, "history_invalidated", chat_id=chat_id)
        await self._outbound.session_updated(chat_id, scope="thread")

    async def discard_owned_chat(
        self,
        connection: ServerConnection,
        chat_id: str,
    ) -> None:
        await self._temporary_chats.discard(connection, chat_id)
        self._transport.webui_detach(connection, chat_id)
        clear_websocket_turns(chat_id)
        self._outbound.discard(chat_id)

    async def cleanup_connection(self, connection: ServerConnection) -> None:
        """Release command-owned state associated with one transport connection."""
        self._dialogues.discard(connection)
        chat_ids = self._transport.webui_connection_chats(connection)
        for chat_id in chat_ids:
            if self._temporary_chats.owns(connection, chat_id):
                await self.discard_owned_chat(connection, chat_id)
            else:
                self._transport.webui_detach(connection, chat_id)
        for chat_id in self._temporary_chats.chat_ids_for_owner(connection):
            await self.discard_owned_chat(connection, chat_id)
        self._transport.webui_clear_connection_default(connection)
        self.gateway.endpoint.discard_connection(connection)
        self.discard_request_lock_if_idle(connection)

    async def broadcast_webui_event(self, event: str, **fields: Any) -> None:
        connections = tuple(self._webui_connections)
        if not connections:
            return
        if len(connections) > 1:
            raw = json.dumps({"event": event, **fields}, ensure_ascii=False, separators=(",", ":"))
            for connection in connections:
                await self._transport.webui_send_raw(connection, raw)
            return
        for connection in connections:
            await self._transport.webui_send_event(connection, event, **fields)

    async def broadcast_user_message(
        self,
        origin: ServerConnection,
        chat_id: str,
        text: str,
        *,
        turn_id: str | None,
        starts_turn: bool,
        waiting_for_model: bool,
        media: list[dict[str, Any]],
        cli_apps: list[dict[str, Any]],
        mcp_presets: list[dict[str, Any]],
        session_mentions: list[SessionMention],
    ) -> None:
        body: dict[str, Any] = {
            "event": "user_message",
            "chat_id": chat_id,
            "text": text,
            "starts_turn": starts_turn,
        }
        if turn_id is not None:
            body["turn_id"] = turn_id
            body["input_id"] = f"user:{turn_id}"
        if waiting_for_model:
            body["waiting_for_model"] = True
        if media:
            body["media_urls"] = media
        if cli_apps:
            body["cli_apps"] = cli_apps
        if mcp_presets:
            body["mcp_presets"] = mcp_presets
        if session_mentions:
            body["session_mentions"] = session_mentions
        live_turn = latest_live_websocket_turn(chat_id)
        if live_turn is not None and live_turn[1] is not None:
            body["started_at"], body["active_turn_id"] = live_turn
        raw = json.dumps(body, ensure_ascii=False)
        for connection in self._transport.webui_subscribers(chat_id):
            if connection is not origin:
                await self._transport.webui_send_raw(connection, raw, label=" user_message ")

    async def workspace_scope_or_error(
        self,
        connection: ServerConnection,
        resolver: Callable[[], Awaitable[Any]],
        *,
        chat_id: str | None = None,
        turn_id: str | None = None,
        request_id: str | None = None,
    ) -> Any | None:
        try:
            return await resolver()
        except WorkspaceScopeError as exc:
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="workspace_scope_rejected",
                reason=exc.message,
                **({"request_id": request_id} if request_id is not None else {}),
                **({"chat_id": chat_id} if chat_id else {}),
                **({"turn_id": turn_id} if turn_id else {}),
            )
            return None

    async def dispatch_legacy_message(
        self,
        connection: ServerConnection,
        client_id: str,
        chat_id: str,
        content: str,
    ) -> None:
        """Authorize legacy text frames through the same workspace boundary."""
        scope = await self.workspace_scope_or_error(
            connection,
            lambda: self._workspaces.scope_for_message(
                {}, chat_id=chat_id, chat_running=False,
                can_change_project=self.workspace_project_selection_available(connection),
            ),
            chat_id=chat_id,
        )
        if scope is None:
            return
        await self._transport.webui_dispatch_message(
            sender_id=client_id, chat_id=chat_id, content=content,
            media=None,
            metadata={
                "remote": getattr(connection, "remote_address", None),
                WORKSPACE_SCOPE_METADATA_KEY: scope.metadata(),
            },
            is_dm=False,
            require_existing_session=False,
            session_generation=None,
        )

    async def dispatch(
        self,
        connection: ServerConnection,
        client_id: str,
        envelope: dict[str, Any],
    ) -> None:
        """Execute one typed WebUI command."""
        command_type = envelope.get("type")
        if command_type in ("get_active_dialogues", "update_active_dialogue"):
            await self._dialogues.command(connection, envelope)
            return
        if command_type == "webui_request":
            await self.start_webui_request(connection, envelope)
            return
        request_id: str | None = None
        if command_type in ("new_chat", "new_temporary_chat", "fork_chat") and "request_id" in envelope:
            raw_request_id = envelope["request_id"]
            if not isinstance(raw_request_id, str) or _WEBUI_REQUEST_ID_RE.fullmatch(raw_request_id) is None:
                await self.send_webui_protocol_error(connection, "invalid chat request_id")
                return
            request_id = raw_request_id
        request_fields = {"request_id": request_id} if request_id is not None else {}
        if command_type == "new_chat":
            chat_id = envelope.get("chat_id")
            if is_channel_chat_reference(chat_id):
                await self._transport.webui_send_event(
                    connection, "error", detail="command_unavailable", chat_id=chat_id, **request_fields,
                )
                return
            new_id = str(uuid.uuid4())
            scope = await self.workspace_scope_or_error(
                connection,
                lambda: self._workspaces.scope_for_new_chat(
                    envelope,
                    can_change_project=self.workspace_project_selection_available(connection),
                ),
                request_id=request_id,
            )
            if scope is None:
                return
            await self._workspaces.stage_scope(new_id, scope)
            self._transport.webui_attach(connection, new_id)
            await self._transport.webui_send_event(
                connection,
                "attached",
                chat_id=new_id,
                **request_fields,
                **(await self._session_projection.attach_fields(webui_session_key(new_id))),
            )
            await self._transport.webui_send_event(
                connection,
                "session_updated",
                chat_id=new_id,
                scope="metadata",
                workspace_scope=scope.payload(),
            )
            await self._outbound.hydrate(new_id)
            return
        if command_type == "new_temporary_chat":
            try:
                new_id = await self._temporary_chats.create(
                    connection,
                    trusted_webui=connection in self._webui_connections,
                )
            except TemporaryChatError as exc:
                await self._transport.webui_send_event(
                    connection, "error", detail=exc.detail, **request_fields,
                )
                return
            self._transport.webui_attach(connection, new_id)
            await self._transport.webui_send_event(
                connection,
                "attached",
                chat_id=new_id,
                temporary=True,
                **request_fields,
            )
            return
        if command_type == "fork_chat":
            await handle_webui_fork_chat(self, connection, envelope, **request_fields)
            return
        if command_type == "discard_temporary_chat":
            chat_id = envelope.get("chat_id")
            if not is_valid_webui_chat_id(chat_id):
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail="invalid temporary chat_id",
                )
                return
            try:
                await self.discard_owned_chat(connection, chat_id)
            except TemporaryChatError as exc:
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail=exc.detail,
                    chat_id=chat_id,
                )
            return
        if command_type == "attach":
            chat_id = envelope.get("chat_id")
            channel_key = channel_session_key(chat_id)
            if channel_key is not None and isinstance(chat_id, str):
                if (connection not in self._webui_connections
                        or not self._transport.is_allowed(client_id)
                        or await self._channel_generation(channel_key) is None):
                    await self._transport.webui_send_event(
                        connection, "error", detail="session_unavailable", chat_id=chat_id,
                    )
                    return
                key = channel_key
            else:
                if not is_valid_webui_chat_id(chat_id):
                    await self._transport.webui_send_event(connection, "error", detail="invalid chat_id")
                    return
                try:
                    self._temporary_chats.validate_attach(chat_id)
                except TemporaryChatError as exc:
                    await self._transport.webui_send_event(connection, "error", detail=exc.detail, chat_id=chat_id)
                    return
                key = webui_session_key(chat_id)
                if await self._is_private_webui_session(key):
                    await self._transport.webui_send_event(
                        connection, "error", detail="session_unavailable", chat_id=chat_id,
                    )
                    return
            self._transport.webui_attach(connection, chat_id)
            if connection in self._webui_connections and envelope.get("include_streams") is True:
                await self._outbound.resume_streams(connection, chat_id)
            fields = await self._session_projection.attach_fields(key)
            if channel_key is not None:
                fields.pop("recovery_state", None)
            if connection in self._webui_connections:
                # Sample after the metadata read and enqueue without another yield.
                fields["live_turn_ids"] = [
                    turn_id for _, turn_id in live_websocket_turns(chat_id) if turn_id is not None
                ]
            await self._transport.webui_send_event(connection, "attached", chat_id=chat_id, **fields)
            await self._outbound.hydrate(chat_id)
            return
        if command_type == "set_sidebar_state":
            if connection not in self._webui_connections:
                await self._transport.webui_send_event(connection, "error", detail="access_denied")
                return
            state = envelope.get("state")
            if not isinstance(state, dict):
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail="invalid_sidebar_state",
                )
                return
            try:
                saved_state = await self._http_router.sidebar_state.write(cast(dict[str, Any], state))
            except (OSError, ValueError):
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail="invalid_sidebar_state",
                )
                return
            await self.broadcast_webui_event("sidebar_state_updated", state=saved_state)
            return
        if command_type == "set_workspace_scope":
            chat_id = envelope.get("chat_id")
            if not is_valid_webui_chat_id(chat_id):
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail="invalid chat_id",
                )
                return
            if await self._is_private_webui_session(webui_session_key(chat_id)):
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail="session_unavailable",
                    chat_id=chat_id,
                )
                return
            try:
                self._temporary_chats.validate_workspace_update(chat_id)
            except TemporaryChatError as exc:
                await self._transport.webui_send_event(
                    connection,
                    "error",
                    detail=exc.detail,
                    chat_id=chat_id,
                )
                return
            scope = await self.workspace_scope_or_error(
                connection,
                lambda: self._workspaces.scope_for_set_request(
                    envelope,
                    chat_id=chat_id,
                    chat_running=latest_live_websocket_turn(chat_id) is not None,
                    can_change_project=self.workspace_project_selection_available(connection),
                ),
                chat_id=chat_id,
            )
            if scope is None:
                return
            if await self.workspace_scope_or_error(
                connection, lambda: self._workspaces.stage_scope(chat_id, scope), chat_id=chat_id,
            ) is None:
                return
            await self._outbound.session_updated(chat_id, scope="metadata")
            await self._transport.webui_send_event(
                connection,
                "session_updated",
                chat_id=chat_id,
                scope="metadata",
                workspace_scope=scope.payload(),
            )
            return
        if command_type == "transcribe_audio":
            event, payload = await webui_transcription_event(
                envelope,
                config_path=self.gateway.settings.config.path,
            )
            await self._transport.webui_send_event(connection, event, **payload)
            return
        if command_type == "message":
            await self._dispatch_message(connection, client_id, envelope)
            return
        await self._transport.webui_send_event(
            connection,
            "error",
            detail=f"unknown type: {command_type!r}",
        )

    async def _dispatch_message(
        self,
        connection: ServerConnection,
        client_id: str,
        envelope: dict[str, Any],
    ) -> None:
        chat_id = envelope.get("chat_id")
        if not isinstance(chat_id, str) or (
            not is_valid_webui_chat_id(chat_id) and channel_session_key(chat_id) is None
        ):
            await self._dispatch_message_once(connection, client_id, envelope)
            return
        async with self._message_lock(chat_id):
            await self._dispatch_message_once(connection, client_id, envelope)

    def _message_lock(self, chat_id: str) -> asyncio.Lock:
        lock = self._message_locks.get(chat_id)
        if lock is None:
            lock = self._message_locks[chat_id] = asyncio.Lock()
        return lock

    def _parse_inbound_attachments(
        self,
        raw_media: Any,
    ) -> tuple[list[str], list[str], list[str | None], list[tuple[bool, int]]]:
        if not isinstance(raw_media, list):
            raise AttachmentUploadError("malformed")
        attachments = cast(list[Any], raw_media)
        if len(attachments) > self._uploads.store.limits.max_count + 1:
            raise AttachmentUploadError("Too many attachments")
        references: list[str] = []
        local_paths: list[str] = []
        media_names: list[str | None] = []
        attachment_order: list[tuple[bool, int]] = []
        for item in attachments:
            if not isinstance(item, dict):
                raise AttachmentUploadError("malformed")
            attachment = cast(dict[str, Any], item)
            reference = attachment.get("reference")
            path = attachment.get("path")
            if "data_url" in attachment or (reference is None) == (path is None):
                raise AttachmentUploadError("Expected an upload reference or local path")
            if path is not None:
                if not isinstance(path, str) or not path or len(path) > 4096:
                    raise AttachmentUploadError("Invalid local attachment path")
                attachment_order.append((True, len(local_paths)))
                local_paths.append(path)
            else:
                if not isinstance(reference, str) or len(reference) > 64:
                    raise AttachmentUploadError("Invalid upload reference")
                attachment_order.append((False, len(references)))
                references.append(reference)
            name = attachment.get("name")
            media_names.append((safe_filename(name) or None) if isinstance(name, str) else None)
        return references, local_paths, media_names, attachment_order

    @staticmethod
    def _model_options_for_message(
        envelope: dict[str, Any], content: str, *, trusted_webui: bool, is_user_shell: bool,
    ) -> ModelOptionsPayload | None:
        if "model_options" not in envelope:
            return None
        if not trusted_webui:
            raise ValueError("model_options requires a trusted WebUI message")
        if is_user_shell or not builtin_command_starts_agent_turn(content):
            return None
        return ModelOptions.parse(envelope["model_options"]).to_dict()

    @staticmethod
    def _message_context_blocks(
        envelope: dict[str, Any], session_mentions: list[SessionMention], *, is_user_shell: bool,
    ) -> list[RuntimeContextBlock]:
        blocks: list[RuntimeContextBlock] = []
        if not is_user_shell and envelope.get("intent") == "create_automation":
            blocks.append(RuntimeContextBlock(
                source="webui_automation_creation",
                content=render_template("agent/automation_creation.md", strip=True),
            ))
        quote = webui_quote_runtime_context({WEBUI_QUOTE_METADATA: envelope.get("quoted_context")})
        if quote is not None:
            blocks.append(quote)
        session_context = session_mentions_runtime_context(session_mentions)
        if session_context is not None:
            blocks.append(session_context)
        return blocks

    async def _dispatch_message_once(
        self,
        connection: ServerConnection,
        client_id: str,
        envelope: dict[str, Any],
    ) -> None:
        chat_id = envelope.get("chat_id")
        content = envelope.get("content")
        channel_key = channel_session_key(chat_id)
        if not isinstance(chat_id, str) or (channel_key is None and not is_valid_webui_chat_id(chat_id)):
            await self._transport.webui_send_event(connection, "error", detail="invalid chat_id")
            return
        session_key = channel_key or webui_session_key(chat_id)
        raw_turn_id = envelope.get("turn_id")
        turn_id = raw_turn_id if isinstance(raw_turn_id, str) and raw_turn_id else None
        rejection_fields = {
            "chat_id": chat_id,
            **({"turn_id": turn_id} if turn_id else {}),
        }
        if not self._transport.is_allowed(client_id):
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="access_denied",
                **rejection_fields,
            )
            return
        if not isinstance(content, str):
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="missing content",
                **rejection_fields,
            )
            return
        session_generation: str | None = None
        if channel_key is not None:
            if (connection not in self._webui_connections or envelope.get("webui") is not True
                    or (session_generation := await self._channel_generation(channel_key)) is None):
                await self._transport.webui_send_event(
                    connection, "error", detail="session_unavailable", **rejection_fields,
                )
                return
            parts = normalize_command_text(content).lower().split(maxsplit=1)
            if (parts and parts[0] in {"/new", "/restart", "/trigger"}) or (
                envelope.get("user_shell") is True and content.startswith("!")
            ):
                await self._transport.webui_send_event(
                    connection, "error", detail="command_unavailable", **rejection_fields,
                )
                return
        message_rejection = self._ingress.validate_text(content)
        if message_rejection is not None:
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="message_rejected",
                reason=message_rejection,
                **rejection_fields,
            )
            return

        command = None
        command_args = ""
        if envelope.get("webui") is True and content.lstrip().startswith("/"):
            head, _, command_args = normalize_command_text(content).partition(" ")
            command = head.lower()
            if replacement := CHAT_UI_COMMAND_REPLACEMENTS.get(command):
                await self._transport.webui_send_event(
                    connection, "error", detail="message_rejected", reason=f"{command} → {replacement}",
                    **rejection_fields,
                )
                return

        # A client may retry the same turn after an ACK was lost. Check before
        # resolving already-committed refs; never dispatch that turn twice.
        now = time.monotonic()
        self._accepted_messages = {
            key: expires for key, expires in self._accepted_messages.items() if expires > now
        }
        if turn_id and (chat_id, turn_id) in self._accepted_messages:
            await self._transport.webui_send_event(
                connection, "message_accepted", chat_id=chat_id, turn_id=turn_id,
                starts_turn=False,
            )
            return

        if channel_key is None and await self._is_private_webui_session(session_key):
            await self._transport.webui_send_event(
                connection, "error", detail="session_unavailable", **rejection_fields,
            )
            return
        try:
            temporary_policy = self._temporary_chats.message_policy(
                connection,
                chat_id,
                content,
            ) if channel_key is None else None
        except TemporaryChatError as exc:
            await self._transport.webui_send_event(
                connection,
                "error",
                detail=exc.detail,
                **rejection_fields,
            )
            return

        raw_media = envelope.get("media", [])
        upload_owner = self._uploads.owner(connection) if raw_media else ""
        try:
            references, local_paths, media_names, attachment_order = (
                self._parse_inbound_attachments(raw_media)
            )
        except AttachmentUploadError as exc:
            await self._transport.webui_send_event(
                connection, "error", detail="attachment_rejected", reason=str(exc),
                **rejection_fields,
            )
            return

        if not content.strip() and not attachment_order:
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="missing content",
                **rejection_fields,
            )
            return
        self._transport.webui_attach(connection, chat_id)
        if temporary_policy is None:
            await self._outbound.hydrate(chat_id)

        if channel_key is not None:
            # External turns use the gateway default scope. Do not let a WebUI
            # request change the shared session's workspace or tool authority.
            scope = self._workspaces.gateway_default_scope()
        elif temporary_policy is not None:
            scope = temporary_policy.workspace_scope
        else:
            scope = await self.workspace_scope_or_error(
                connection,
                lambda: self._workspaces.scope_for_message(
                    envelope,
                    chat_id=chat_id,
                    chat_running=latest_live_websocket_turn(chat_id) is not None,
                    can_change_project=self.workspace_project_selection_available(connection),
                ),
                chat_id=chat_id,
                turn_id=turn_id,
            )
        if scope is None:
            return

        # Re-check after awaiting scope resolution in case allowlist access was revoked mid-flight.
        if not self._transport.is_allowed(client_id):
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="access_denied",
                **rejection_fields,
            )
            return

        metadata: dict[str, Any] = {
            "remote": getattr(connection, "remote_address", None)
        }
        if envelope.get("webui") is True:
            metadata["webui"] = True
            locale = envelope.get("locale")
            if content.lstrip().startswith("/") and isinstance(locale, str) and 0 < len(locale) <= 64:
                metadata["locale"] = locale
            metadata.update(self._transcripts.client_turn_metadata(envelope.get("turn_id")))
        trusted_webui = metadata.get("webui") is True and connection in self._webui_connections
        # The settings Restart button uses the existing silent command protocol.
        # Its routing chat ID is not a new conversation or a workspace update.
        system_command = (
            trusted_webui and turn_id is not None
            and turn_id.startswith(WEBUI_SYSTEM_COMMAND_TURN_PREFIX) and not attachment_order
        )
        restart_control = system_command and content.strip().lower() == "/restart"
        model_control = system_command and command == "/model"
        if model_control:
            metadata[INBOUND_META_MODEL_CONTROL] = True
        if restart_control:
            metadata[WEBUI_RESTART_CONTROL_METADATA_KEY] = True
        is_user_shell = (
            trusted_webui
            and envelope.get("user_shell") is True
            and content.startswith("!")
        )
        if is_user_shell:
            metadata[INBOUND_META_USER_SHELL] = True
        try:
            options = self._model_options_for_message(
                envelope, content, trusted_webui=trusted_webui, is_user_shell=is_user_shell,
            )
        except ValueError as exc:
            await self._transport.webui_send_event(
                connection, "error", detail=str(exc), **rejection_fields,
            )
            return
        if options is not None:
            metadata[INBOUND_META_MODEL_OPTIONS] = options
        dispatch_content = (
            f"{USER_SHELL_COMMAND} {content[1:].lstrip()}" if is_user_shell else content
        )
        cli_apps = normalize_cli_app_mentions(envelope.get("cli_apps"))
        if cli_apps:
            metadata["cli_apps"] = cli_apps
        raw_mcp_presets = envelope.get("mcp_presets")
        mcp_presets = (
            await asyncio.to_thread(
                normalize_mcp_preset_mentions,
                raw_mcp_presets,
                config_path=self.gateway.settings.config.path,
            )
            if raw_mcp_presets
            else []
        )
        if mcp_presets:
            metadata["mcp_presets"] = mcp_presets
        session_mentions: list[SessionMention] = []
        if trusted_webui and self._session_access is not None:
            session_mentions = await self._session_access.normalize_mentions(
                envelope.get("session_mentions"),
                exclude_session_key=session_key,
            )
            if session_mentions:
                metadata["session_mentions"] = session_mentions
        metadata[WORKSPACE_SCOPE_METADATA_KEY] = scope.metadata()
        # Revalidate after all asynchronous scope/hydration work. Commit before
        # persisting paths, with no intervening await, so expiry cannot remove
        # files referenced by the canonical transcript.
        try:
            local = [
                await asyncio.to_thread(
                    inspect_local_attachment, path, scope=scope, limits=self._uploads.store.limits,
                )
                for path in local_paths
            ]
            uploaded = self._uploads.store.inspect(references, owner=upload_owner) if references else []
            validate_attachment_batch(
                [item["mime"] for item in local] + [item.mime for item in uploaded],
                limits=self._uploads.store.limits,
            )
            media_paths: list[str] = [
                local[index]["path"] if is_local else str(uploaded[index].path)
                for is_local, index in attachment_order
            ]
            if len(set(media_paths)) != len(media_paths):
                raise AttachmentUploadError("Duplicate attachment reference")
            if references:
                self._uploads.store.commit(references, owner=upload_owner)
        except (ValueError, WebUIFilePreviewError) as exc:
            await self._transport.webui_send_event(
                connection, "error", detail="attachment_rejected", reason=str(exc),
                **rejection_fields,
            )
            return
        if local:
            metadata[INBOUND_META_LOCAL_MEDIA] = [item["path"] for item in local]
        if temporary_policy is not None:
            self._temporary_chats.register_media(connection, chat_id, [str(item.path) for item in uploaded])
        is_webui = metadata.get("webui") is True
        stop_control = content.lstrip().startswith("/") and normalize_command_text(content).lower() == "/stop"
        create_trigger = system_command and command == "/trigger" and bool(command_args) and not (
            cli_apps or mcp_presets or session_mentions or normalize_webui_quote(envelope.get("quoted_context"))
        )
        if create_trigger:
            metadata[INBOUND_META_TRIGGER_CONTROL] = True
        show_user_message = is_webui and not (model_control or restart_control or stop_control or create_trigger)
        queued_owner = None
        if is_webui and not is_user_shell and builtin_command_starts_agent_turn(content):
            queued_owner = register_queued_websocket_turn_if_idle(chat_id, turn_id)
            if queued_owner is not None:
                metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = queued_owner

        # Live presentation only: a follow-up accepted while another turn owns the chat.
        waiting_for_model = (
            is_webui and temporary_policy is None and turn_id is not None
            and not restart_control and not is_user_shell and not content.lstrip().startswith("/")
            and queued_owner is None and latest_live_websocket_turn(chat_id) is not None
        )
        accepted = False
        session_created = False
        try:
            if not restart_control and channel_key is None:
                admission = await self.workspace_scope_or_error(
                    connection,
                    lambda: self._workspaces.persist_scope(
                        chat_id,
                        scope,
                        model_control=model_control,
                        expected_generation=(
                            temporary_policy.session_generation
                            if temporary_policy is not None
                            else None
                        ),
                    ),
                    chat_id=chat_id,
                    turn_id=turn_id,
                )
                if admission is None:
                    return
                session_generation, session_created = admission
            if session_generation is not None:
                metadata[HISTORY_GENERATION_METADATA_KEY] = session_generation
            if show_user_message and temporary_policy is None and channel_key is None:
                await self._transcripts.append_user_message(
                    chat_id,
                    content,
                    metadata=metadata,
                    media_paths=media_paths or None,
                    cli_apps=cli_apps or None,
                    mcp_presets=mcp_presets or None,
                    session_mentions=session_mentions or None,
                )
            if trusted_webui:
                if temporary_policy is None and not system_command and not is_user_shell:
                    metadata[WEBUI_SESSION_TOOLS_METADATA_KEY] = [chat_id, session_key]
                context_blocks = self._message_context_blocks(
                    envelope, session_mentions, is_user_shell=is_user_shell,
                )
                if context_blocks:
                    metadata[RUNTIME_CONTEXT_INPUT_META] = context_blocks
            await self._transport.webui_dispatch_message(
                sender_id=client_id,
                chat_id=chat_id,
                content=dispatch_content,
                media=media_paths or None,
                metadata=metadata,
                is_dm=False,
                require_existing_session=temporary_policy is not None or channel_key is not None,
                session_generation=session_generation,
                session_key=channel_key,
            )
            accepted = True
            if turn_id:
                self._accepted_messages[(chat_id, turn_id)] = time.monotonic() + 600
                if len(self._accepted_messages) > 1024:
                    del self._accepted_messages[next(iter(self._accepted_messages))]
        except BaseException:
            await self._workspaces.rollback_scope_admission(chat_id, session_generation, created=session_created)
            raise
        finally:
            if not accepted and queued_owner is not None:
                clear_websocket_turn_if_current(chat_id, queued_owner)

        media = self._media.augment_transcript_user_media(
            media_paths, local_paths=[item["path"] for item in local],
            session_key=session_key,
        ) if is_webui else []
        for attachment, name in zip(media, media_names, strict=False):
            if name:
                attachment["name"] = name
        if is_webui and not restart_control and session_created:
            await self._outbound.session_updated(chat_id, scope="metadata")
        if show_user_message:
            await self.broadcast_user_message(
                connection,
                chat_id,
                content,
                turn_id=turn_id,
                starts_turn=queued_owner is not None,
                waiting_for_model=waiting_for_model,
                media=media,
                cli_apps=cli_apps,
                mcp_presets=mcp_presets,
                session_mentions=session_mentions,
            )
        if is_webui and turn_id:
            started_at, active_turn_id = latest_live_websocket_turn(chat_id) or (None, None)
            await self._transport.webui_send_event(
                connection,
                "message_accepted",
                chat_id=chat_id,
                turn_id=turn_id,
                starts_turn=queued_owner is not None,
                **({"waiting_for_model": True} if waiting_for_model else {}),
                **({"media_urls": media} if media else {}),
                **(
                    {"active_turn_id": active_turn_id}
                    if active_turn_id is not None
                    else {}
                ),
                **(
                    {"started_at": started_at}
                    if active_turn_id is not None and started_at is not None
                    else {}
                ),
            )

    async def start_webui_request(
        self,
        connection: ServerConnection,
        envelope: dict[str, Any],
    ) -> None:
        request_id = envelope.get("request_id")
        if not isinstance(request_id, str) or _WEBUI_REQUEST_ID_RE.fullmatch(request_id) is None:
            await self._transport.webui_send_event(
                connection,
                "error",
                detail="invalid webui request_id",
            )
            return
        if connection not in self._webui_connections:
            await self.send_webui_response(
                connection,
                request_id,
                status=403,
                message="access_denied",
            )
            return

        action = envelope.get("action")
        payload = envelope.get("payload")
        if not isinstance(action, str) or re.fullmatch(
            r"[a-z][a-z0-9_.]{0,127}",
            action,
        ) is None:
            await self.send_webui_response(
                connection,
                request_id,
                status=400,
                message="invalid WebUI mutation action",
            )
            return
        if not isinstance(payload, dict):
            await self.send_webui_response(
                connection,
                request_id,
                status=400,
                message="WebUI mutation payload must be an object",
            )
            return

        payload = cast(dict[str, Any], payload)
        # Recheck locality before consulting the reconnect/replay cache.
        if action.startswith("profile_import.") and not self._http_router.allow_profile_import(connection):
            await self.send_webui_response(connection, request_id, status=403, message="access_denied")
            return
        if action == "attachment.inspect":
            # Read-only and connection-scoped: never retain filesystem results in
            # the mutation replay cache. Send admission always checks again.
            chat_id, path = payload.get("chat_id"), payload.get("path")
            channel_key = channel_session_key(chat_id)
            if not isinstance(path, str) or (
                chat_id is not None and not (isinstance(chat_id, str) and (
                    channel_key is not None or is_valid_webui_chat_id(chat_id)
                ))
            ):
                await self.send_webui_response(
                    connection, request_id, status=400, message="invalid attachment request",
                )
                return
            try:
                if channel_key is not None:
                    if await self._channel_generation(channel_key) is None:
                        await self.send_webui_response(
                            connection, request_id, status=404, message="Session unavailable",
                        )
                        return
                    scope = self._workspaces.gateway_default_scope()
                elif chat_id is None:
                    scope = await self._workspaces.scope_for_new_chat(
                        payload, can_change_project=self.workspace_project_selection_available(connection),
                    )
                else:
                    policy = self._temporary_chats.message_policy(connection, chat_id, "")
                    scope = policy.workspace_scope if policy is not None else (
                        await self._workspaces.scope_for_message(
                            payload, chat_id=chat_id,
                            chat_running=latest_live_websocket_turn(chat_id) is not None,
                            can_change_project=self.workspace_project_selection_available(connection),
                        )
                    )
                result = await asyncio.to_thread(
                    inspect_local_attachment, path, scope=scope, limits=self._uploads.store.limits,
                )
            except (TemporaryChatError, WorkspaceScopeError, WebUIFilePreviewError) as exc:
                await self.send_webui_response(
                    connection, request_id, status=getattr(exc, "status", 404), message=str(exc),
                )
            else:
                await self.send_webui_response(
                    connection, request_id,
                    result={**result, "url": self._media.local_attachment_url(
                        result["path"], session_key=channel_key or webui_session_key(chat_id),
                    ) if chat_id is not None else ""},
                )
            return

        if action == "temporary_chat.file_preview":
            # Connection-owned, read-only, and deliberately outside the mutation
            # replay cache: private paths/content must not outlive this request.
            preview_payload = cast(dict[str, object], payload)
            chat_id = preview_payload.get("chat_id")
            path = preview_payload.get("path")
            probe = preview_payload.get("probe") is True
            metadata_only = preview_payload.get("metadata") is True
            if not isinstance(chat_id, str) or not isinstance(path, str):
                await self.send_webui_response(
                    connection, request_id, status=400, message="invalid preview request",
                )
                return
            try:
                policy = self._temporary_chats.message_policy(connection, chat_id, "")
                if policy is None:
                    raise TemporaryChatError("temporary_chat_unavailable")
                if metadata_only:
                    result = await asyncio.to_thread(
                        file_reference_payload, path, scope=policy.workspace_scope,
                    )
                elif probe:
                    result = await asyncio.to_thread(
                        file_preview_availability_payload, path, scope=policy.workspace_scope,
                    )
                else:
                    result = await asyncio.to_thread(
                        file_preview_payload, path, scope=policy.workspace_scope,
                    )
            except TemporaryChatError as exc:
                await self.send_webui_response(
                    connection, request_id, status=404, message=exc.detail,
                )
            except WebUIFilePreviewError as exc:
                if probe and not metadata_only and exc.status in {400, 403, 404, 413, 415}:
                    await self.send_webui_response(
                        connection, request_id, result={"available": False},
                    )
                else:
                    await self.send_webui_response(
                        connection, request_id, status=exc.status, message=exc.message,
                    )
            else:
                await self.send_webui_response(connection, request_id, result=result)
            return

        payload_digest = hashlib.sha256(
            json.dumps(
                payload,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        ).digest()
        self.prune_request_operations()
        operation = self.request_operations.get(request_id)
        is_replay = operation is not None
        if operation is not None and (
            operation.action != action or operation.payload_digest != payload_digest
        ):
            await self.send_webui_response(
                connection,
                request_id,
                status=409,
                message="request_id was already used for a different WebUI mutation",
            )
            return
        if operation is None:
            operation_task = asyncio.create_task(
                self.execute_webui_request(
                    connection,
                    action,
                    payload,
                )
            )
            new_operation = WebUIRequestOperation(
                action=action,
                payload_digest=payload_digest,
                task=operation_task,
            )
            operation = new_operation
            self.request_operations[request_id] = new_operation

            def mark_complete(_task: asyncio.Task[WebUIRequestResult]) -> None:
                current = self.request_operations.get(request_id)
                if current is not new_operation:
                    return
                new_operation.completed_at = time.monotonic()
                self.prune_request_operations()

            operation_task.add_done_callback(mark_complete)

        key = (connection, request_id)
        if key in self.request_tasks:
            return
        delivery_task = asyncio.create_task(
            self.deliver_webui_request(
                connection,
                request_id,
                operation.task,
                sequence=is_replay,
            )
        )
        self.request_tasks[key] = delivery_task

    def prune_request_operations(self) -> None:
        now = time.monotonic()
        for request_id, operation in tuple(self.request_operations.items()):
            if (
                operation.completed_at is not None
                and now - operation.completed_at >= _WEBUI_REQUEST_CACHE_TTL_S
            ):
                self.request_operations.pop(request_id, None)

        completed = sorted(
            (
                (operation.completed_at, request_id)
                for request_id, operation in self.request_operations.items()
                if operation.completed_at is not None
            ),
            key=lambda item: item[0],
        )
        for _, request_id in completed[:-_WEBUI_REQUEST_CACHE_MAX]:
            self.request_operations.pop(request_id, None)

    def discard_request_lock_if_idle(self, connection: ServerConnection) -> None:
        if connection in self._webui_connections:
            return
        if any(task_connection is connection for task_connection, _ in self.request_tasks):
            return
        self.request_locks.pop(connection, None)

    async def deliver_webui_request(
        self,
        connection: ServerConnection,
        request_id: str,
        operation_task: asyncio.Task[WebUIRequestResult],
        *,
        sequence: bool = False,
    ) -> None:
        try:
            lock = self.request_locks.setdefault(connection, asyncio.Lock()) if sequence else nullcontext()
            async with lock:
                result = await asyncio.shield(operation_task)
                await self.send_webui_response(
                    connection,
                    request_id,
                    result=result.result,
                    status=result.status,
                    message=result.message,
                    on_sent=result.on_sent,
                )
        finally:
            self.request_tasks.pop((connection, request_id), None)
            self.discard_request_lock_if_idle(connection)

    async def execute_webui_request(
        self,
        connection: ServerConnection,
        action: str,
        payload: dict[str, Any],
    ) -> WebUIRequestResult:
        try:
            lock = self.request_locks.setdefault(connection, asyncio.Lock())
            async with lock:
                if action == "gateway.stop":
                    if payload:
                        return WebUIRequestResult(status=400, message="gateway.stop takes no arguments")
                    stop = self._http_router.request_gateway_stop
                    if stop is None:
                        return WebUIRequestResult(status=503, message="Gateway stop unavailable")
                    try:
                        self._http_router.bus.admission.check()
                    except RuntimeMaintenanceError:
                        return WebUIRequestResult(status=503, message="Gateway update is being verified. Retry shortly.")
                    # Queueing the acknowledgment isn't delivery: only the socket writer
                    # may trigger this process's idempotent shutdown event after send().
                    return WebUIRequestResult(result={"status": "stopping"}, on_sent=stop)
                if action == "chat.edit":
                    try:
                        chat_id = payload.get("chat_id")
                        if not is_valid_webui_chat_id(chat_id):
                            raise EditError("edit_invalid_request")
                        if await self._is_private_webui_session(webui_session_key(chat_id)):
                            return WebUIRequestResult(status=404, message="session_unavailable")
                        with self._http_router.bus.admission.activity():
                            async with self._message_lock(chat_id), self._outbound.history_lock(chat_id):
                                result = await edit_webui_message(self, payload)
                    except EditError as exc:
                        return WebUIRequestResult(status=409, message=exc.code)
                    except RuntimeMaintenanceError:
                        return WebUIRequestResult(
                            status=503, message="Gateway update is being verified. Retry shortly.",
                        )
                    return WebUIRequestResult(result=result)
                if action in {"background.update", "background.delete", "background.style"}:
                    from nanobot.webui.background import (
                        MAX_BYTES,
                        save_background,
                        save_background_style,
                    )

                    async def mutate_background() -> WebUIRequestResult:
                        try:
                            with self._http_router.bus.admission.activity():
                                directory = self._http_router.settings.config.path.parent / "webui"
                                if action == "background.delete":
                                    await asyncio.to_thread((directory / "background.png").unlink, missing_ok=True)
                                elif action == "background.style":
                                    try:
                                        await asyncio.to_thread(save_background_style, directory, payload.get("blur"), payload.get("veil"))
                                    except ValueError as exc:
                                        return WebUIRequestResult(status=400, message=str(exc))
                                else:
                                    reference = payload.get("reference")
                                    if not isinstance(reference, str):
                                        return WebUIRequestResult(status=400, message="Invalid attachment reference")
                                    owner = self._uploads.owner(connection)
                                    try:
                                        entry = self._uploads.store.inspect([reference], owner=owner)[0]
                                        # Claim before yielding so disconnect cleanup cannot unlink the worker's source.
                                        self._uploads.store.commit([reference], owner=owner)

                                        def persist_staged_background() -> None:
                                            try:
                                                with entry.path.open("rb") as source:
                                                    data = source.read(MAX_BYTES + 1)
                                                save_background(directory, data, entry.mime)
                                            finally:
                                                entry.path.unlink(missing_ok=True)

                                        await asyncio.to_thread(persist_staged_background)
                                    except (AttachmentUploadError, ValueError) as exc:
                                        return WebUIRequestResult(status=400, message=str(exc))
                                return WebUIRequestResult(result={"ok": True})
                        except RuntimeMaintenanceError:
                            return WebUIRequestResult(status=503, message="Gateway update is being verified. Retry shortly.")
                        except Exception:
                            # shield_and_drain gives cancellation precedence; retain an
                            # observable failure even when its caller was cancelled.
                            logger.exception("Background mutation '{}' failed", action)
                            raise

                    async with self._background_lock:
                        return await shield_and_drain(mutate_background())
                response = await self._http_router.dispatch_webui_mutation(
                    connection,
                    action,
                    payload,
                )
                if 200 <= response.status_code < 300:
                    if action == "sidebar.update":
                        await self.broadcast_webui_event("sidebar_state_updated", state=response.result)
                    elif action == "sessions.archive":
                        await self._dialogues.changed(payload["keys"], confirmed_removal=payload["archived"])
                        await self.broadcast_webui_event("sessions_changed")
                    elif (action in {"settings.feature.enable", "settings.feature.disable", "profile_import.apply"}
                          or (action == "settings.channel.configure" and payload.get("enable"))
                          or (action.startswith("settings.channel.connect.") and response.result
                              and response.result.get("status") == "succeeded")):
                        await self.broadcast_webui_event("sessions_changed")
                    elif action == "session.delete" and response.result and response.result.get("deleted"):
                        await self._dialogues.changed([payload["key"]], confirmed_removal=True)
                        await self.broadcast_webui_event("sessions_changed")
                    elif (
                        action == "subagent.promote"
                        and response.result
                        and isinstance(response.result.get("session_key"), str)
                    ):
                        await self._dialogues.mark_viewed(response.result["session_key"])
                        await self.broadcast_webui_event("sessions_changed")
                    return WebUIRequestResult(result=response.result)
                return WebUIRequestResult(status=response.status_code, message=response.message)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("WebUI mutation '{}' failed", action)
            return WebUIRequestResult(
                status=500,
                message="WebUI mutation failed",
            )

    async def send_webui_response(
        self,
        connection: ServerConnection,
        request_id: str,
        *,
        result: Any = None,
        status: int | None = None,
        message: str | None = None,
        on_sent: Callable[[], None] | None = None,
    ) -> None:
        payload: dict[str, Any] = {"event": "webui_response", "request_id": request_id, "ok": status is None}
        if status is None:
            payload["result"] = result
        else:
            payload["error"] = {"status": status, "message": message or "WebUI mutation failed"}
        await self._transport.webui_send_raw(
            connection, json.dumps(payload, ensure_ascii=False), label=" webui_response ",
            on_sent=on_sent if status is None else None,
        )

    async def close(self) -> None:
        """Cancel command work and release application-owned gateway state."""
        delivery_tasks = tuple(self.request_tasks.values())
        operation_tasks = tuple(operation.task for operation in self.request_operations.values())
        for task in (*delivery_tasks, *operation_tasks):
            task.cancel()
        if delivery_tasks:
            await asyncio.gather(*delivery_tasks, return_exceptions=True)
        if operation_tasks:
            await asyncio.gather(*operation_tasks, return_exceptions=True)
        self.request_tasks.clear()
        self.request_locks.clear()
        self.request_operations.clear()
        await self._http_router.settings_routes.close()
        self.gateway.tokens.clear()
        self.gateway.endpoint.clear()
        self._temporary_chats.close()
