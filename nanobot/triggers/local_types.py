from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, cast

from nanobot.utils.dict_keys import store_fields, store_int, store_value

TriggerStatus = Literal["ok", "error"]


@dataclass
class TriggerRunRecord:
    """A single local trigger delivery record."""

    run_at_ms: int
    status: TriggerStatus
    error: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "TriggerRunRecord":
        return cls(
            run_at_ms=store_int(data, "run_at_ms"),
            status=str(data.get("status") or "error"),  # type: ignore[arg-type]
            error=data.get("error"),
        )

    def to_dict(self) -> dict[str, Any]:
        return store_fields(self, "run_at_ms", "status", "error")


@dataclass
class LocalTrigger:
    """A session-bound local trigger."""

    id: str
    name: str
    enabled: bool
    channel: str
    chat_id: str
    session_key: str
    sender_id: str = "trigger"
    origin_metadata: dict[str, Any] = field(default_factory=dict)
    created_at_ms: int = 0
    updated_at_ms: int = 0
    last_message: str = ""
    last_run_at_ms: int | None = None
    last_status: TriggerStatus | None = None
    last_error: str | None = None
    run_history: list[TriggerRunRecord] = field(default_factory=list)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "LocalTrigger":
        raw_history = cast(list[object], store_value(data, "run_history") or [])
        history: list[TriggerRunRecord] = [
            record
            if isinstance(record, TriggerRunRecord)
            else TriggerRunRecord.from_dict(cast(dict[str, Any], record))
            for record in raw_history
            if isinstance(record, (dict, TriggerRunRecord))
        ]
        return cls(
            id=str(data["id"]),
            name=str(data.get("name") or data["id"]),
            enabled=bool(data.get("enabled", True)),
            channel=str(data.get("channel") or ""),
            chat_id=str(store_value(data, "chat_id", "")),
            session_key=str(store_value(data, "session_key", "")),
            sender_id=str(store_value(data, "sender_id") or "trigger"),
            origin_metadata=dict(store_value(data, "origin_metadata") or {}),
            created_at_ms=store_int(data, "created_at_ms"),
            updated_at_ms=store_int(data, "updated_at_ms"),
            last_message=str(store_value(data, "last_message") or ""),
            last_run_at_ms=store_int(data, "last_run_at_ms", None),
            last_status=store_value(data, "last_status"),
            last_error=store_value(data, "last_error"),
            run_history=history,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            **store_fields(
                self, "id", "name", "enabled", "channel", "chat_id", "session_key", "sender_id", "origin_metadata",
                "created_at_ms", "updated_at_ms", "last_message", "last_run_at_ms", "last_status", "last_error",
            ),
            "runHistory": [record.to_dict() for record in self.run_history],
        }


@dataclass
class TriggerDelivery:
    """One pending local trigger delivery written by the CLI."""

    id: str
    trigger_id: str
    content: str
    created_at_ms: int
    attempts: int = 0
    last_error: str | None = None
    path: Path | None = field(default=None, compare=False, repr=False)

    @classmethod
    def from_dict(
        cls,
        data: dict[str, Any],
        *,
        path: Path | None = None,
    ) -> "TriggerDelivery":
        return cls(
            id=str(data["id"]),
            trigger_id=str(store_value(data, "trigger_id", "")),
            content=str(data.get("content") or ""),
            created_at_ms=store_int(data, "created_at_ms"),
            attempts=store_int(data, "attempts"),
            last_error=data.get("lastError") or data.get("last_error"),
            path=path,
        )

    def to_dict(self) -> dict[str, Any]:
        return store_fields(self, "id", "trigger_id", "content", "created_at_ms", "attempts", "last_error")
