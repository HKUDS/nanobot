import asyncio
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal, cast

from nanobot.bus.delivery import DeliveryRequest

if TYPE_CHECKING:
    from nanobot.events import AgentEvent

# Optional ``OutboundMessage.metadata`` key for structured, channel-agnostic UI
# payloads. Value is JSON-serializable with at least ``kind``; rich clients may
# render it and other channels may ignore unknown keys.
OUTBOUND_META_AGENT_UI = "_agent_ui"

# Internal-only inbound metadata minted by trusted transports and runtime
# services. Never accept these keys verbatim from an untrusted client.
INBOUND_META_RUNTIME_CONTROL = "_runtime_control"
INBOUND_META_USER_SHELL = "_user_shell"
INBOUND_META_MODEL_OPTIONS = "_model_options"
INBOUND_META_MODEL_CONTROL = "_model_control"
INBOUND_META_TRIGGER_CONTROL = "_trigger_control"
INBOUND_META_INPUT_ID = "_input_id"
RUNTIME_CONTROL_SESSION_DISCARD = "session_discard"

# Transport-provided turn correlation; the persisted spelling is retained for clients.
INBOUND_META_TURN_ID = "webui_turn_id"
INBOUND_META_LOCAL_MEDIA = "local_media_paths"
INBOUND_META_MESSAGE_SOURCE = "_webui_message_source"
# Set by authenticated WebUI ingress, never copied from an envelope's metadata.
INBOUND_META_RESTART_CONTROL = "_webui_restart_control"


@dataclass(frozen=True, slots=True)
class DirectActorProvenance:
    """Trusted adapter proof of a verified direct 1:1 human audience."""

    transport: str
    account_id: str = field(repr=False)
    actor_id: str = field(repr=False)

    def __post_init__(self) -> None:
        for label, value in (
            ("transport", self.transport),
            ("account_id", self.account_id),
            ("actor_id", self.actor_id),
        ):
            if (
                type(value) is not str
                or not value
                or value != value.strip()
                or "\0" in value
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
            ):
                raise ValueError(
                    f"DirectActorProvenance.{label} must be a clean non-empty string"
                )


@dataclass
class InboundMessage:
    """Message received from a chat channel."""

    channel: str
    sender_id: str
    chat_id: str
    content: str
    timestamp: datetime = field(default_factory=lambda: datetime.now(UTC).astimezone())
    media: list[str] = field(default_factory=list)  # Media paths or URLs
    metadata: dict[str, Any] = field(default_factory=dict)
    session_key_override: str | None = None  # Optional override for thread-scoped sessions
    require_existing_session: bool = False
    input_role: Literal["user", "system"] | None = None
    session_generation: str | None = None  # Trusted identity assigned at session admission
    direct_actor: DirectActorProvenance | None = field(
        default=None,
        kw_only=True,
        repr=False,
    )

    def __post_init__(self) -> None:
        if self.direct_actor is not None and not isinstance(
            cast(object, self.direct_actor),
            DirectActorProvenance,
        ):
            raise TypeError(
                "InboundMessage.direct_actor must be a DirectActorProvenance or None"
            )
        raw = self.metadata.get("message_id")
        if raw is not None and not isinstance(raw, str):
            message_id = str(raw) if isinstance(raw, int) and not isinstance(raw, bool) else None
            self.metadata = {**self.metadata, "message_id": message_id}

    @property
    def session_key(self) -> str:
        """Unique key for session identification."""
        return self.session_key_override or f"{self.channel}:{self.chat_id}"

    @property
    def is_user_input(self) -> bool:
        """Whether this message should enter the conversation as user input."""
        if self.input_role is not None:
            return self.input_role == "user"
        return self.channel != "system"


@dataclass
class OutboundMessage:
    """Message to send to a chat channel.

    ``event`` carries internal runtime/UI semantics. ``metadata`` is reserved
    for channel routing context (``message_id``, thread ids, etc.) and optional
    ``OUTBOUND_META_AGENT_UI`` blobs for rich clients.
    """

    channel: str
    chat_id: str
    content: str
    reply_to: str | None = None
    media: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)
    buttons: list[list[str]] = field(default_factory=list)
    event: "AgentEvent | None" = None
    delivery: DeliveryRequest | None = None
    delivery_id: str | None = None
    # Process-local acknowledgement; queue admission is not a completed send.
    sent: asyncio.Future[None] | None = field(default=None, repr=False, compare=False)

    def confirm_sent(self) -> None:
        if self.sent is not None and not self.sent.done():
            self.sent.set_result(None)
