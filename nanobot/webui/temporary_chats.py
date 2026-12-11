from __future__ import annotations

import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nanobot.bus.events import (
    INBOUND_META_RUNTIME_CONTROL,
    RUNTIME_CONTROL_SESSION_DISCARD,
    InboundMessage,
)
from nanobot.bus.queue import MessageBus
from nanobot.command.application import register_builtin_commands
from nanobot.command.router import CommandRouter
from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.security.workspace_access import WorkspaceScope
from nanobot.session.manager import SessionManager
from nanobot.webui.session_identity import webui_session_key
from nanobot.webui.workspaces import WebUIWorkspaceController

_TEMPORARY_CHAT_DISABLED_TOOLS = frozenset({
    "create_goal",
    "update_goal",
    "cron",
    "local_trigger",
    "subagent",
})
_TEMPORARY_CHAT_COMMANDS = frozenset({"/model", "/stop"})


class TemporaryChatError(ValueError):
    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


@dataclass(frozen=True)
class TemporaryChatMessagePolicy:
    session_generation: str
    workspace_scope: WorkspaceScope


class WebUITemporaryChats:
    def __init__(
        self,
        *,
        bus: MessageBus,
        session_manager: SessionManager | None,
        workspaces: WebUIWorkspaceController,
        logger: Any,
    ) -> None:
        self._bus = bus
        self._sessions = session_manager
        self._workspaces = workspaces
        self._logger = logger
        self._commands = CommandRouter()
        register_builtin_commands(self._commands)
        self._owners: dict[str, object] = {}
        self._owner_chat_ids: dict[object, set[str]] = {}
        self._known_transient_chat_ids: set[str] = set()
        self._media_paths: dict[str, set[str]] = {}

    def _cached_session_is_transient(self, chat_id: str) -> bool:
        if self._sessions is None:
            return False
        identity = self._sessions.state.peek_identity(webui_session_key(chat_id))
        return identity is not None and not identity.policy.persist

    async def create(self, owner: object, *, trusted_webui: bool) -> str:
        if not trusted_webui:
            raise TemporaryChatError("access_denied")
        if self._sessions is None:
            raise TemporaryChatError("temporary_chat_unavailable")

        chat_id = str(uuid.uuid4())
        session = await self._sessions.state.register_transient(
            webui_session_key(chat_id),
            disabled_tools=_TEMPORARY_CHAT_DISABLED_TOOLS,
        )
        if session.policy.persist:
            raise RuntimeError("Temporary Chat must use a non-persistent session policy")
        self._owners[chat_id] = owner
        self._owner_chat_ids.setdefault(owner, set()).add(chat_id)
        self._known_transient_chat_ids.add(chat_id)
        return chat_id

    def message_policy(
        self,
        owner: object,
        chat_id: str,
        content: str,
    ) -> TemporaryChatMessagePolicy | None:
        if not self._cached_session_is_transient(chat_id):
            if chat_id in self._known_transient_chat_ids:
                raise TemporaryChatError("temporary_chat_unavailable")
            return None
        if self._owners.get(chat_id) is not owner or self._sessions is None:
            raise TemporaryChatError("temporary_chat_unavailable")

        identity = self._sessions.state.peek_identity(webui_session_key(chat_id))
        if identity is None:
            raise TemporaryChatError("temporary_chat_unavailable")

        command = self._commands.command_name(content)
        if command is not None and command not in _TEMPORARY_CHAT_COMMANDS:
            raise TemporaryChatError("temporary_chat_command_rejected")

        return TemporaryChatMessagePolicy(
            session_generation=identity.generation,
            workspace_scope=self._workspaces.restricted_default_scope(),
        )

    def validate_attach(self, chat_id: str) -> None:
        if not self._cached_session_is_transient(chat_id):
            if chat_id in self._known_transient_chat_ids:
                raise TemporaryChatError("temporary_chat_unavailable")
            return
        raise TemporaryChatError("temporary_chat_unavailable")

    def validate_workspace_update(self, chat_id: str) -> None:
        if self._cached_session_is_transient(chat_id):
            raise TemporaryChatError("temporary_chat_workspace_rejected")
        if chat_id in self._known_transient_chat_ids:
            raise TemporaryChatError("temporary_chat_unavailable")

    def register_media(self, owner: object, chat_id: str, paths: list[str]) -> None:
        if not paths:
            return
        if self._owners.get(chat_id) is not owner:
            raise TemporaryChatError("temporary_chat_unavailable")
        self._media_paths.setdefault(chat_id, set()).update(paths)

    def chat_ids_for_owner(self, owner: object) -> tuple[str, ...]:
        return tuple(self._owner_chat_ids.get(owner, ()))

    def owns(self, owner: object, chat_id: str) -> bool:
        return self._owners.get(chat_id) is owner

    def should_persist_transcript(self, chat_id: str) -> bool:
        return (
            not self._cached_session_is_transient(chat_id)
            and chat_id not in self._known_transient_chat_ids
        )

    def _discard_media(self, chat_id: str) -> None:
        for raw_path in self._media_paths.pop(chat_id, set()):
            try:
                Path(raw_path).unlink(missing_ok=True)
            except OSError:
                self._logger.warning("failed to remove a temporary WebUI attachment")

    def _forget_owner(self, owner: object, chat_id: str) -> None:
        self._owners.pop(chat_id, None)
        chat_ids = self._owner_chat_ids.get(owner)
        if chat_ids is None:
            return
        chat_ids.discard(chat_id)
        if not chat_ids:
            self._owner_chat_ids.pop(owner, None)

    async def discard(self, owner: object, chat_id: str) -> None:
        if (
            not self._cached_session_is_transient(chat_id)
            or self._owners.get(chat_id) is not owner
        ):
            raise TemporaryChatError("temporary_chat_unavailable")

        session_key = webui_session_key(chat_id)
        self._forget_owner(owner, chat_id)
        self._discard_media(chat_id)
        if self._sessions is not None:
            await self._sessions.state.discard(session_key)
        try:
            await self._bus.publish_inbound(
                InboundMessage(
                    channel="websocket",
                    sender_id="webui",
                    chat_id=chat_id,
                    content="",
                    metadata={
                        INBOUND_META_RUNTIME_CONTROL: RUNTIME_CONTROL_SESSION_DISCARD,
                    },
                )
            )
        except RuntimeMaintenanceError:
            self._logger.debug("Skipping temporary chat discard bus notice during maintenance")

    def close(self) -> None:
        for chat_id in tuple(self._owners):
            self._discard_media(chat_id)
            if self._sessions is not None:
                self._sessions.state.forget_transient(webui_session_key(chat_id))
        self._owners.clear()
        self._owner_chat_ids.clear()
        self._known_transient_chat_ids.clear()
