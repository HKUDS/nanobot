import asyncio
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal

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


InputKind = Literal[
    "user",
    "subagent_result",
    "session_message",
    "automation",
    "recovery",
    "control",
    "system",
]

_INTERNAL_INPUT_KINDS: frozenset[str] = frozenset({
    "subagent_result",
    "session_message",
    "control",
    "system",
})


@dataclass
class InboundMessage:
    """Message entering the runtime bus (from a channel or internal session producer)."""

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
    input_kind: InputKind | None = None

    @classmethod
    def for_session(
        cls,
        *,
        session_key: str,
        content: str,
        input_kind: InputKind,
        sender_id: str,
        metadata: dict[str, Any] | None = None,
        media: list[str] | None = None,
        timestamp: datetime | None = None,
        session_generation: str | None = None,
        require_existing_session: bool = False,
        input_role: Literal["user", "system"] | None = None,
    ) -> "InboundMessage":
        """Construct a session-addressed input without channel/chat_id encoding."""
        kwargs: dict[str, Any] = {
            "channel": "",
            "sender_id": sender_id,
            "chat_id": "",
            "content": content,
            "media": list(media or ()),
            "metadata": dict(metadata or {}),
            "session_key_override": session_key,
            "require_existing_session": require_existing_session,
            "input_role": input_role,
            "session_generation": session_generation,
            "input_kind": input_kind,
        }
        if timestamp is not None:
            kwargs["timestamp"] = timestamp
        return cls(**kwargs)

    @property
    def effective_input_kind(self) -> InputKind:
        """Resolved domain kind of this input, independent of transport channel."""
        if self.input_kind is not None:
            return self.input_kind
        if self.metadata.get(INBOUND_META_RUNTIME_CONTROL):
            return "control"
        if self.channel == "system":
            if (
                self.sender_id == "subagent"
                and self.metadata.get("injected_event") == "subagent_result"
            ):
                return "subagent_result"
            if self.input_role == "user" or self.sender_id in {"session", "session_timeout"}:
                return "session_message"
            return "system"
        return "user"

    @property
    def is_internal_input(self) -> bool:
        """Whether this input originated inside the runtime rather than an external channel."""
        return self.effective_input_kind in _INTERNAL_INPUT_KINDS

    @property
    def is_external_user_turn(self) -> bool:
        """Whether this input is an external channel user turn (eligible for commands/goals)."""
        return not self.is_internal_input

    def __post_init__(self) -> None:
        raw = self.metadata.get("message_id")
        if raw is not None and not isinstance(raw, str):
            message_id = str(raw) if isinstance(raw, int) and not isinstance(raw, bool) else None
            self.metadata = {**self.metadata, "message_id": message_id}

    @property
    def session_key(self) -> str:
        """Unique key for session identification."""
        if self.session_key_override:
            return self.session_key_override
        if self.channel == "system":
            return self.chat_id if ":" in self.chat_id else f"cli:{self.chat_id}"
        return f"{self.channel}:{self.chat_id}"

    @property
    def is_user_input(self) -> bool:
        """Whether this message should enter the conversation as user input."""
        if self.input_role is not None:
            return self.input_role == "user"
        return self.effective_input_kind in {"user", "session_message", "automation", "recovery"}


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
