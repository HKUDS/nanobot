from __future__ import annotations

from abc import ABC, abstractmethod
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any, Literal, cast
from uuid import uuid4

from loguru import logger

from nanobot.bus.events import INBOUND_META_INPUT_ID, InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.channels.reply_images import ReplyImageStream, prepare_reply_images
from nanobot.channels.turn_notices import turn_failure_notice_text
from nanobot.command.results import as_text_message
from nanobot.config.live_settings import SettingsStore
from nanobot.config.network import NetworkConfig
from nanobot.events import AgentEvent
from nanobot.pairing import (
    PAIRING_CODE_META_KEY,
    format_pairing_reply,
    generate_code,
    is_approved,
    record_delivery,
)
from nanobot.pairing.events import PairingChanged
from nanobot.utils.tool_hints import format_tool_event_hints


class BaseChannel(ABC):
    name: str = "base"
    display_name: str = "Base"
    uses_shared_proxy: bool = False
    send_progress: bool = True
    send_tool_hints: bool = True
    show_reasoning: bool = True
    show_compaction_notices: bool = False

    def __init__(
        self, config: Any, bus: MessageBus, *, network: NetworkConfig | None = None,
    ):
        self.config = config
        self.network = network if network is not None else NetworkConfig()
        self.logger = logger.bind(channel=self.name)
        self.bus = bus
        self._settings_store: SettingsStore | None = None
        self._reply_images: defaultdict[tuple[str, str | None], ReplyImageStream] = defaultdict(ReplyImageStream)
        self._running = False

    async def transcribe_audio(self, file_path: str | Path) -> str:
        try:
            from nanobot.audio.transcription import (
                resolve_transcription_config,
                transcribe_audio_file,
            )
            from nanobot.config.loader import load_config

            return await transcribe_audio_file(file_path, resolve_transcription_config(load_config()))
        except Exception:
            self.logger.exception("Audio transcription failed")
            return ""

    async def send_command_result(self, msg: OutboundMessage) -> Literal["queued"] | None:
        await self.send(as_text_message(msg))

    async def login(self, force: bool = False) -> bool:
        return True

    @abstractmethod
    async def start(self) -> None:
        pass

    @abstractmethod
    async def stop(self) -> None:
        pass

    @abstractmethod
    async def send(self, msg: OutboundMessage) -> None:
        pass

    def can_batch_send(self, previous: OutboundMessage, following: OutboundMessage) -> bool:
        return False

    async def send_batch(self, messages: Sequence[OutboundMessage]) -> None:
        raise NotImplementedError("Channels opting into batching must implement send_batch")

    def format_turn_failure_notice(self, notice: TurnFailureNotice, msg: OutboundMessage) -> str:
        return turn_failure_notice_text(notice)

    def bind_settings(self, store: SettingsStore) -> None:
        self._settings_store = store

    @property
    def tool_hint_max_length(self) -> int:
        return self._settings_store.current.tool_hint_max_length if self._settings_store is not None else 40

    async def prepare_reply(
        self, msg: OutboundMessage, *, workspace: Path, media_dir: Path,
    ) -> tuple[OutboundMessage, ...]:
        return await prepare_reply_images(msg, self._reply_images, workspace, media_dir)

    def prepare_tool_events(self, msg: OutboundMessage) -> OutboundMessage:
        event = msg.event
        if isinstance(event, ProgressEvent) and event.tool_hint and event.tool_events:
            return replace(msg, content=format_tool_event_hints(
                event.tool_events, max_length=self.tool_hint_max_length,
            ))
        return msg

    @property
    def has_pending_delivery(self) -> bool:
        return False

    def progress_transport_defaults(self) -> tuple[bool, bool] | None:
        return None

    def tool_activity(self, event: ProgressEvent) -> AgentEvent | None:
        """Optional status-only event when the progress message is hidden."""
        return None

    def should_retry_send_error(self, error: Exception) -> bool:
        return True

    def start_error_message(self, error: Exception) -> str | None:
        return None

    async def send_delta(
        self,
        chat_id: str,
        delta: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
        stream_end: bool = False,
        resuming: bool = False,
        merge_next: bool = False,
    ) -> None:
        pass

    async def send_reasoning_delta(
        self,
        chat_id: str,
        delta: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
    ) -> None:
        return

    async def send_reasoning_end(
        self,
        chat_id: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
    ) -> None:
        return

    async def send_file_edit_events(
        self,
        chat_id: str,
        edits: list[dict[str, Any]],
        metadata: dict[str, Any] | None = None,
    ) -> None:
        return

    async def send_reasoning(self, msg: OutboundMessage) -> None:
        if not msg.content:
            return
        stream_id = getattr(msg.event, "stream_id", None)
        await self.send_reasoning_delta(
            msg.chat_id,
            msg.content,
            msg.metadata,
            stream_id=stream_id,
        )
        await self.send_reasoning_end(
            msg.chat_id,
            msg.metadata,
            stream_id=stream_id,
        )

    @property
    def supports_streaming(self) -> bool:
        cfg = self.config
        config_mapping = cast(dict[str, Any], cfg) if isinstance(cfg, dict) else None
        streaming: Any = (
            config_mapping.get("streaming", False)
            if config_mapping is not None
            else getattr(cast(Any, cfg), "streaming", False)
        )
        return bool(streaming) and type(self).send_delta is not BaseChannel.send_delta

    def is_allowed(self, sender_id: str) -> bool:
        if isinstance(self.config, dict):
            config_mapping = cast(dict[str, Any], self.config)
            allow_list: Any = (
                config_mapping.get("allow_from") or config_mapping.get("allowFrom") or []
            )
        else:
            allow_list = getattr(self.config, "allow_from", None) or []
        if "*" in allow_list:
            return True
        if str(sender_id) in allow_list:
            return True
        if is_approved(self.name, str(sender_id)):
            return True
        return False

    def _pairing_changed(self) -> None:
        self.bus.publish_nowait(PairingChanged())

    async def _send_pairing_reply(self, sender_id: str, chat_id: str) -> None:
        try:
            code = generate_code(self.name, str(sender_id), on_change=self._pairing_changed)
        except OSError:
            self.logger.warning(
                "Pairing store unavailable; dropping DM from {}", sender_id
            )
            return
        record_delivery(code, "sending", on_change=self._pairing_changed)
        try:
            await self.send(
                OutboundMessage(
                    channel=self.name,
                    chat_id=str(chat_id),
                    content=format_pairing_reply(code),
                    metadata={PAIRING_CODE_META_KEY: code},
                )
            )
        except Exception:
            record_delivery(code, "failed", on_change=self._pairing_changed)
            raise
        record_delivery(code, "sent", on_change=self._pairing_changed)
        self.logger.info(
            "Sent pairing code {} to sender {} in chat {}",
            code, sender_id, chat_id,
        )

    async def _handle_message(
        self,
        sender_id: str,
        chat_id: str,
        content: str,
        media: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        session_key: str | None = None,
        is_dm: bool = False,
        authorization_id: str | None = None,
        require_existing_session: bool = False,
        session_generation: str | None = None,
        *,
        assign_input_id: bool = True,
    ) -> bool:
        permission_id = authorization_id if authorization_id is not None else sender_id
        if not self.is_allowed(permission_id):
            if is_dm:
                await self._send_pairing_reply(sender_id, chat_id)
            else:
                self.logger.warning(
                    "Access denied for sender {}. "
                    "Add them to allowFrom list in config to grant access.",
                    sender_id,
                )
            return False

        meta = metadata or {}
        if assign_input_id:
            meta = {**meta, INBOUND_META_INPUT_ID: f"input:{uuid4().hex}"}
        if self.supports_streaming:
            meta = {**meta, "_wants_stream": True}

        msg = InboundMessage(
            channel=self.name,
            sender_id=str(sender_id),
            chat_id=str(chat_id),
            content=content,
            media=media or [],
            metadata=meta,
            session_key_override=session_key,
            session_generation=session_generation,
            require_existing_session=require_existing_session,
        )

        await self.bus.publish_inbound(msg)
        return True

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        return {"enabled": False}

    @classmethod
    def refresh_feature_metadata(
        cls,
        config_path: Path,
        *,
        instance_id: str = "default",
    ) -> bool:
        return False

    @property
    def is_running(self) -> bool:
        return self._running
