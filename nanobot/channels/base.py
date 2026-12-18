from __future__ import annotations

from abc import ABC, abstractmethod
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any, Literal, cast
from uuid import uuid4

from loguru import logger

from nanobot.bus.events import (
    INBOUND_META_INPUT_ID,
    INBOUND_META_REPLY_TO_AGENT,
    INBOUND_META_SEPARATE_TURN,
    INBOUND_META_TURN_ID,
    InboundMessage,
    OutboundMessage,
)
from nanobot.bus.outbound_events import ProgressEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.channels.input_buffer import InputBuffer
from nanobot.channels.reply_images import ReplyImageStream, prepare_reply_images
from nanobot.channels.turn_notices import turn_failure_notice_text
from nanobot.command.results import as_text_message
from nanobot.config.live_settings import SettingsStore
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import ChatInputPolicy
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
    """
    Abstract base class for chat channel implementations.

    Each channel (Telegram, Discord, etc.) should implement this interface
    to integrate with the nanobot message bus.
    """

    name: str = "base"
    display_name: str = "Base"
    # Opt-in construction capability, not a channel configuration field.
    uses_shared_proxy: bool = False
    # Additional reply identity within one chat and session, in adapter metadata.
    debounce_target_fields: tuple[str, ...] = ("thread_id", "reply_to", "reply_to_message_id")
    send_progress: bool = True
    send_tool_hints: bool = True
    show_reasoning: bool = True
    show_compaction_notices: bool = False

    def __init__(
        self, config: Any, bus: MessageBus, *, network: NetworkConfig | None = None,
    ):
        """
        Initialize the channel.

        Args:
            config: Channel-specific configuration.
            bus: The message bus for communication.
            network: Instance-scoped shared network settings.
        """
        self.config = config
        self.network = network if network is not None else NetworkConfig()
        self.logger = logger.bind(channel=self.name)
        self.bus = bus
        self.input_policy = ChatInputPolicy()
        self.input_buffer: InputBuffer | None = None
        self._settings_store: SettingsStore | None = None
        self._reply_images: defaultdict[tuple[str, str | None], ReplyImageStream] = defaultdict(ReplyImageStream)
        self._running = False

    async def transcribe_audio(self, file_path: str | Path) -> str:
        """Transcribe an audio file with the configured provider. Returns empty string on failure."""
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
        """Present a command receipt. Buffered adapters return 'queued' and confirm after writing."""
        await self.send(as_text_message(msg))

    async def login(self, force: bool = False) -> bool:
        """
        Perform channel-specific interactive login (e.g. QR code scan).

        Args:
            force: If True, ignore existing credentials and force re-authentication.

        Returns True if already authenticated or login succeeds.
        Override in subclasses that support interactive login.
        """
        return True

    @abstractmethod
    async def start(self) -> None:
        """
        Start the channel and begin listening for messages.

        This should be a long-running async task that:
        1. Connects to the chat platform
        2. Listens for incoming messages
        3. Forwards messages to the bus via _handle_message()
        """
        pass

    @abstractmethod
    async def stop(self) -> None:
        """Stop the channel and clean up resources."""
        pass

    @abstractmethod
    async def send(self, msg: OutboundMessage) -> None:
        """
        Send a message through this channel.

        Args:
            msg: The message to send.

        Implementations should raise on delivery failure so the channel manager
        can apply any retry policy in one place.
        Raise ChannelNotReadyError only before submitting any part of a message.
        Raise DeliveryRejectedError for a rejected destination or policy.
        Other exceptions have an unknown delivery outcome for scheduled results.
        A normal return confirms this adapter completed, not a recipient read receipt.
        """
        pass

    def can_batch_send(self, previous: OutboundMessage, following: OutboundMessage) -> bool:
        """Opt in to sending adjacent, unscheduled envelopes together.

        The synchronous predicate must preserve channel-owned event, turn and
        generation boundaries. Returning True requires implementing ``send_batch``.
        """
        return False

    async def send_batch(self, messages: Sequence[OutboundMessage]) -> None:
        """Send an ordered batch approved by ``can_batch_send``.

        The manager does not retry a batch: a failure may follow partial delivery.
        Like ``send``, returning confirms completion of the adapter's work.
        """
        raise NotImplementedError("Channels opting into batching must implement send_batch")

    def format_turn_failure_notice(self, notice: TurnFailureNotice, msg: OutboundMessage) -> str:
        """Return sendable notice text, using the destination's routing/locale if needed.

        Scheduled delivery persists this projection so retries do not render it again.
        """
        return turn_failure_notice_text(notice)

    def bind_settings(self, store: SettingsStore) -> None:
        self._settings_store = store

    @property
    def tool_hint_max_length(self) -> int:
        """Read the current hint limit when projecting structured tool activity."""
        return self._settings_store.current.tool_hint_max_length if self._settings_store is not None else 40

    async def prepare_reply(
        self, msg: OutboundMessage, *, workspace: Path, media_dir: Path,
    ) -> tuple[OutboundMessage, ...]:
        """Render local images as attachments unless the channel handles Markdown natively."""
        return await prepare_reply_images(msg, self._reply_images, workspace, media_dir)

    def prepare_tool_events(self, msg: OutboundMessage) -> OutboundMessage:
        """Project tool activity once before delivery; override for native UI.

        Keep the core event unchanged and reuse the returned envelope throughout
        retries, including adapters that track already-sent multipart messages.
        """
        event = msg.event
        if isinstance(event, ProgressEvent) and event.tool_hint and event.tool_events:
            return replace(msg, content=format_tool_event_hints(
                event.tool_events, max_length=self.tool_hint_max_length,
            ))
        return msg

    @property
    def has_pending_delivery(self) -> bool:
        """Whether delivery outlives an awaited ``send``/streaming call.

        The manager already accounts for awaited sends and retries. Channels
        that enqueue their own writes must expose that work here, including
        transport cleanup, before a gateway can be considered idle.
        """
        return False

    def progress_transport_defaults(self) -> tuple[bool, bool] | None:
        """Return channel-owned defaults for progress and tool-hint messages.

        ``None`` keeps the global channel policy. Channels should override this
        only when their transport requires different defaults.
        """
        return None

    def should_retry_send_error(self, error: Exception) -> bool:
        """Return whether the channel manager may retry a failed delivery.

        Channels with protocol-level business errors can override this hook to
        prevent retries that cannot succeed until external state changes.
        Transport and unexpected errors remain retryable by default.
        """
        return True

    def start_error_message(self, error: Exception) -> str | None:
        """Return an actionable public message for a channel startup failure.

        Channel-specific exception handling stays in the owning channel. Returning
        ``None`` keeps the manager's generic fallback.
        """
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
        """Deliver a streaming text chunk.

        Override in subclasses to enable streaming. Implementations should
        raise on delivery failure so the channel manager can retry.

        Stateful implementations should key buffers by ``stream_id`` rather
        than only by ``chat_id`` when it is provided.

        ``merge_next`` marks a resumable provider boundary whose next text
        segment belongs to the same user-visible message.
        """
        pass

    async def send_reasoning_delta(
        self,
        chat_id: str,
        delta: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
    ) -> None:
        """Stream a chunk of model reasoning/thinking content.

        Default is no-op. Channels with a native low-emphasis primitive
        (Slack context block, Telegram expandable blockquote, Discord
        subtext, WebUI italic bubble, ...) override to render reasoning
        as a subordinate trace that updates in place as the model thinks.

        Streaming contract mirrors :meth:`send_delta`: stateful implementations
        should key buffers by ``stream_id`` rather than only by ``chat_id``.
        """
        return

    async def send_reasoning_end(
        self,
        chat_id: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
    ) -> None:
        """Mark the end of a reasoning stream segment.

        Default is no-op. Channels that buffer ``send_reasoning_delta``
        chunks for in-place updates use this signal to flush and freeze
        the rendered group; one-shot channels can ignore it entirely.
        """
        return

    async def send_file_edit_events(
        self,
        chat_id: str,
        edits: list[dict[str, Any]],
        metadata: dict[str, Any] | None = None,
    ) -> None:
        """Deliver structured live file-edit events.

        Default is no-op. Channels with a rich activity surface can override
        this to render editing progress without receiving empty text messages.
        """
        return

    async def send_reasoning(self, msg: OutboundMessage) -> None:
        """Deliver a complete reasoning block.

        Default implementation reuses the streaming pair so plugins only
        need to override the delta/end methods. Equivalent to one delta
        with the full content followed immediately by an end marker —
        keeps a single rendering path for both streamed and one-shot
        reasoning (e.g. DeepSeek-R1's final-response ``reasoning_content``).
        """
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
        """True when config enables streaming AND this subclass implements send_delta."""
        cfg = self.config
        config_mapping = cast(dict[str, Any], cfg) if isinstance(cfg, dict) else None
        streaming: Any = (
            config_mapping.get("streaming", False)
            if config_mapping is not None
            else getattr(cast(Any, cfg), "streaming", False)
        )
        return bool(streaming) and type(self).send_delta is not BaseChannel.send_delta

    def is_allowed(self, sender_id: str) -> bool:
        """Check sender permission: star > allowlist > pairing store > deny."""
        if isinstance(self.config, dict):
            config_mapping = cast(dict[str, Any], self.config)
            allow_list: Any = (
                config_mapping.get("allow_from") or config_mapping.get("allowFrom") or []
            )
        else:
            allow_list = getattr(self.config, "allow_from", None) or []
        if "*" in allow_list:
            return True
        # allowFrom entries are opaque tokens — must match exactly.
        if str(sender_id) in allow_list:
            return True
        if is_approved(self.name, str(sender_id)):
            return True
        return False

    def _pairing_changed(self) -> None:
        self.bus.publish_nowait(PairingChanged())

    async def _send_pairing_reply(self, sender_id: str, chat_id: str) -> None:
        """Issue and deliver a DM pairing code for an unauthorized sender."""
        try:
            code = generate_code(self.name, str(sender_id), on_change=self._pairing_changed)
        except OSError:
            # Transient pairing-store I/O failure: skip the pairing
            # reply for this message rather than crash the handler.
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
        allow_debounce: bool = True,
    ) -> bool:
        """Handle a message after checking its authorization subject.

        Return True once the gateway accepts the message, including buffered text.
        Set ``allow_debounce=False`` when acceptance must mean delivery to the bus.
        Return False for a denied message, including when a pairing reply was sent.
        Delivery errors propagate; callers must not acknowledge on an exception.

        ``sender_id`` is the identity recorded on the inbound message.  Channels
        where access is scoped to another entity (for example, a group or room)
        can pass that entity as ``authorization_id`` without changing the
        sender's identity.  When omitted, authorization remains sender-based.
        """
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

        await self._publish_inbound(msg, allow_debounce=allow_debounce)
        return True

    async def _publish_inbound(self, msg: InboundMessage, *, allow_debounce: bool = True) -> None:
        """Apply input policy only after the channel has authorized this message."""
        # A native reply or a submitted WebUI turn already has an explicit destination.
        # WebUI keeps waiting drafts locally until it is time to send them.
        if (
            self.input_policy.busy_policy == "queue"
            and not msg.metadata.get(INBOUND_META_REPLY_TO_AGENT)
            and not msg.metadata.get(INBOUND_META_TURN_ID)
        ):
            msg.metadata = {**msg.metadata, INBOUND_META_SEPARATE_TURN: True}
        if self.input_buffer is None:
            await self.bus.publish_inbound(msg)
        else:
            delay = self.input_policy.debounce_ms if allow_debounce else 0
            await self.input_buffer.publish(msg, delay, self.debounce_target_fields, self._discard_buffered_input)

    def _discard_buffered_input(self, msg: InboundMessage) -> None:
        """Schedule transport cleanup without blocking the next inbound message."""

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        """Return default config for onboard. Override in plugins to auto-populate config.json."""
        return {"enabled": False}

    @classmethod
    def refresh_feature_metadata(
        cls,
        config_path: Path,
        *,
        instance_id: str = "default",
    ) -> bool:
        """Refresh persisted display metadata after an explicit settings action."""
        return False

    @property
    def is_running(self) -> bool:
        """Check if the channel is running."""
        return self._running
