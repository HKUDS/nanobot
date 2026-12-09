"""Slash-command receipts: named facts for clients and readable text for IM."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from typing import Any

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import (
    CommandLine,
    CommandOutcome,
    CommandPart,
    CommandResultEvent,
    CreatedTrigger,
    LiteralLine,
)
from nanobot.command_copy import command_text


@dataclass
class CommandReply:
    """Transport-neutral slash-command outcome projected by the delivery router."""

    event: CommandResultEvent
    metadata: dict[str, Any] = field(default_factory=dict)
    # Process-local acknowledgement resolved once the primary destination delivers (e.g. /restart).
    sent: asyncio.Future[None] | None = field(default=None, repr=False, compare=False)
    locale: object = None

    @property
    def content(self) -> str:
        return ""

    def text(self, locale: object = None) -> str:
        effective_locale = locale if locale is not None else (
            self.locale if self.locale is not None else self.metadata.get("locale")
        )
        return render(self.event.parts, effective_locale)

    def confirm_sent(self) -> None:
        if self.sent is not None and not self.sent.done():
            self.sent.set_result(None)

    def to_outbound(
        self,
        channel: str,
        chat_id: str,
        *,
        base_metadata: Mapping[str, Any] | None = None,
    ) -> OutboundMessage:
        """Project this domain reply to a concrete channel ``OutboundMessage``."""
        merged: dict[str, Any] = {**(base_metadata or {}), **self.metadata}
        if self.locale is not None and "locale" not in merged:
            merged["locale"] = self.locale
        return OutboundMessage(
            channel=channel,
            chat_id=chat_id,
            content="",
            metadata=merged,
            event=self.event,
            sent=self.sent,
        )


def line(key: str, **values: str | int | float) -> CommandLine:
    return {"key": key, "values": values}


def render(parts: tuple[CommandPart, ...], locale: object = None) -> str:
    def translate(part: CommandPart) -> str:
        if "text" in part:
            return part["text"]
        return part.get("prefix", "") + command_text(part["key"], locale, **part["values"])

    return "\n".join(translate(part) for part in parts)


def message_text(msg: OutboundMessage | CommandReply) -> str:
    """Plain-text projection for text channels, direct calls and the session log."""
    if isinstance(msg, CommandReply):
        return msg.text()
    if isinstance(msg.event, CommandResultEvent):
        return render(msg.event.parts, msg.metadata.get("locale"))
    return msg.content


def as_text_message(msg: OutboundMessage) -> OutboundMessage:
    if not isinstance(msg.event, CommandResultEvent):
        return msg
    # Preserve literal command syntax and diagnostics on Markdown-capable text channels.
    literal = msg.event.command in {
        "/help", "/__shell", "/status", "/model", "/goal", "/cancel_goal", "/dream-prompt",
        "/evaluator-prompt", "/dream-log", "/dream-restore", "/trigger",
    } or any(p.get("key") in {"invalid.command", "invalid.args", "dream.no_input"} for p in msg.event.parts)
    metadata = {**msg.metadata, "render_as": "text"} if literal else msg.metadata
    return replace(msg, content=message_text(msg), metadata=metadata)


def command_reply(
    msg: InboundMessage | None, command: str, *parts: CommandLine | str,
    metadata: dict[str, Any] | None = None, notification_id: str | None = None,
    outcome: CommandOutcome | None = None, switched_preset: str | None = None,
    created_trigger: CreatedTrigger | None = None,
) -> CommandReply:
    """Build a transport-neutral ``CommandReply`` without channel routing fields."""
    structured = tuple(LiteralLine(text=p) if isinstance(p, str) else p for p in parts)
    locale = (msg.metadata or {}).get("locale") if msg is not None else None
    return CommandReply(
        event=CommandResultEvent(
            command=command,
            parts=structured,
            notification_id=notification_id,
            outcome=outcome,
            switched_preset=switched_preset,
            created_trigger=created_trigger,
        ),
        metadata=dict(metadata or {}),
        locale=locale,
    )


def command_result(
    channel: str, chat_id: str, command: str, *parts: CommandLine | str,
    metadata: dict[str, Any], notification_id: str | None = None,
    outcome: CommandOutcome | None = None, switched_preset: str | None = None,
    created_trigger: CreatedTrigger | None = None,
) -> OutboundMessage:
    """Channel-side helper constructing a routed ``OutboundMessage`` for a command receipt."""
    structured = tuple(LiteralLine(text=p) if isinstance(p, str) else p for p in parts)
    return OutboundMessage(
        channel=channel, chat_id=chat_id, content="",
        metadata=metadata,
        event=CommandResultEvent(command=command, parts=structured, notification_id=notification_id,
                                 outcome=outcome, switched_preset=switched_preset, created_trigger=created_trigger),
    )
