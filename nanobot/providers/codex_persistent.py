"""Codex catalog guidance and the model-visible budget for a single root turn."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from nanobot.providers.oauth_catalog_parsing import mapping


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def timestamp(value: datetime) -> str:
    return value.strftime("%Y-%m-%d %H:%M:%S UTC")


@dataclass(slots=True)
class TurnClock:
    # A renewal moves the model's deadline, never the runtime's actual limits.
    anchor: datetime = field(default_factory=lambda: utc_now())

    def deadline(self, budget: TurnBudget, now: datetime) -> datetime:
        if budget.refresh_seconds and (now - self.anchor).total_seconds() >= budget.refresh_seconds:
            self.anchor = now
        return self.anchor + timedelta(seconds=budget.seconds)


@dataclass(frozen=True, slots=True)
class TurnBudget:
    instructions: str
    template: str
    seconds: int
    refresh_seconds: int

    @classmethod
    def parse(cls, value: object) -> TurnBudget | None:
        raw = mapping(value)
        instructions = raw.get("instructions")
        template = raw.get("deadline_template")
        seconds = raw.get("budget_seconds")
        refresh = raw.get("refresh_interval_seconds")
        if not (
            isinstance(instructions, str) and isinstance(template, str) and "{{ deadline }}" in template
            and type(seconds) is int and 0 < seconds <= 2**32 - 1
        ):
            return None
        return cls(instructions, template, seconds, refresh if type(refresh) is int and refresh > 0 else 0)


@dataclass(frozen=True, slots=True)
class PersistentMode:
    instructions: str
    budget: TurnBudget | None

    @classmethod
    def parse(cls, value: object) -> PersistentMode:
        messages = mapping(value)
        instructions = messages.get("persistent_instructions")
        if not isinstance(instructions, str):
            instructions = "Follow through on the requested work and verify the result before finishing."
        return cls(instructions, TurnBudget.parse(messages.get("persistent_turn_budget")))

    def apply(self, body: dict[str, Any], clock: TurnClock) -> None:
        now = utc_now()
        sections: list[str] = []
        if self.instructions.strip():
            sections.append(f"<persistent_mode>\n{self.instructions}\n</persistent_mode>")
        if self.budget:
            sections.append(self.budget.instructions)
        tools: list[dict[str, Any]] = body.get("tools") or []
        names = {tool.get("name") for tool in tools}
        # Resolve catalog tool references against this request, including tool-free finalization.
        message = "message" if "message" in names else "a reply to the user"
        guidance = (
            "\n\n".join(sections)
            .replace("{{ async_message_tool }}", message)
            .replace("{{ approval_request_channel }}", "")
            .replace("functions.send_message_to_user_async", message)
            .replace("clock.curr_time", "clock" if "clock" in names else "the current time reminder")
        )
        if guidance:
            guidance += "\nStay within the user's request and existing permissions. Use only the tools available here."
            body["instructions"] = "\n\n".join(filter(None, (body.get("instructions"), guidance)))
        # Changing top-level instructions invalidates WebSocket continuation. Keep
        # the policy stable and append only the latest turn's timing information.
        reading = timestamp(now)
        if self.budget:
            deadline = timestamp(clock.deadline(self.budget, now))
            reading += "\n" + self.budget.template.replace("{{ deadline }}", deadline)
        reminder = f"<current_time_reminder>{reading}</current_time_reminder>"
        body["input"] = [*body["input"], {"role": "developer", "content": reminder}]


def is_time_reminder(item: dict[str, Any]) -> bool:
    content = item.get("content")
    return (
        item.get("role") == "developer" and isinstance(content, str)
        and content.startswith("<current_time_reminder>") and content.endswith("</current_time_reminder>")
    )
