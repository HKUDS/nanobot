from __future__ import annotations

from dataclasses import dataclass, field
from functools import cache
from typing import Any, Literal, cast, overload

from pydantic.alias_generators import to_camel

from nanobot.utils.dict_keys import get_camel_snake

# Only model field names pass through this cache, never arbitrary metadata keys.
_store_key = cache(to_camel)


def _store_value(data: dict[str, Any], name: str, default: Any = None) -> Any:
    return get_camel_snake(data, _store_key(name), name, default)


def _store_fields(record: object, *names: str) -> dict[str, Any]:
    return {_store_key(name): getattr(record, name) for name in names}


@overload
def _store_int(value: Any, default: Literal[None]) -> int | None: ...


@overload
def _store_int(value: Any, default: int = 0) -> int: ...


def _store_int(value: Any, default: int | None = 0) -> int | None:
    if value is None or value == "":
        return default
    return int(value)


@dataclass
class CronSchedule:
    """Schedule definition for a cron job."""
    kind: Literal["at", "every", "cron"]
    # For "at": timestamp in ms
    at_ms: int | None = None
    # For "every": interval in ms
    every_ms: int | None = None
    # For "cron": cron expression (e.g. "0 9 * * *")
    expr: str | None = None
    # Timezone for cron expressions
    tz: str | None = None

    @classmethod
    def from_store_dict(cls, data: dict[str, Any]) -> CronSchedule:
        return cls(
            kind=data["kind"],
            at_ms=_store_int(_store_value(data, "at_ms"), None),
            every_ms=_store_int(_store_value(data, "every_ms"), None),
            expr=data.get("expr"),
            tz=data.get("tz"),
        )


@dataclass
class CronPayload:
    """What to do when the job runs."""
    kind: Literal["system_event", "agent_turn"] = "agent_turn"
    message: str = ""
    # Legacy delivery fields used by pre-session-bound cron jobs.
    deliver: bool = False
    channel: str | None = None
    to: str | None = None
    channel_meta: dict[str, Any] = field(default_factory=dict)
    session_key: str | None = None  # original session key for correct session recording
    origin_channel: str | None = None
    origin_chat_id: str | None = None
    origin_metadata: dict[str, Any] = field(default_factory=dict)
    binding_version: int = 0

    @classmethod
    def from_store_dict(cls, data: dict[str, Any]) -> CronPayload:
        return cls(
            kind=data.get("kind", "agent_turn"),
            message=data.get("message", ""),
            deliver=data.get("deliver", False),
            channel=data.get("channel"),
            to=data.get("to"),
            channel_meta=dict(_store_value(data, "channel_meta") or {}),
            session_key=_store_value(data, "session_key"),
            origin_channel=_store_value(data, "origin_channel"),
            origin_chat_id=_store_value(data, "origin_chat_id"),
            origin_metadata=dict(_store_value(data, "origin_metadata") or {}),
            binding_version=_store_int(_store_value(data, "binding_version", 0)),
        )


@dataclass
class CronRunResult:
    """Result and durable record identity returned by a cron executor."""

    run_id: str
    response: str
    error: str | None = None


@dataclass
class CronRunRecord:
    """A single execution record for a cron job."""
    run_at_ms: int
    status: Literal["ok", "error", "skipped"]
    duration_ms: int = 0
    error: str | None = None
    run_id: str | None = None
    session_key: str | None = None

    @classmethod
    def from_store_dict(cls, data: dict[str, Any]) -> CronRunRecord:
        run_id = _store_value(data, "run_id")
        return cls(
            run_at_ms=_store_int(_store_value(data, "run_at_ms", 0)),
            status=data["status"],
            duration_ms=_store_int(_store_value(data, "duration_ms", 0)),
            error=data.get("error"),
            run_id=run_id if isinstance(run_id, str) else None,
            session_key=_store_value(data, "session_key"),
        )


@dataclass
class CronJobState:
    """Runtime state of a job."""
    next_run_at_ms: int | None = None
    last_run_at_ms: int | None = None
    last_status: Literal["ok", "error", "skipped"] | None = None
    last_error: str | None = None
    run_history: list[CronRunRecord] = field(default_factory=list)

    @classmethod
    def from_store_dict(cls, data: dict[str, Any]) -> CronJobState:
        history = cast(list[object], _store_value(data, "run_history") or [])
        return cls(
            next_run_at_ms=_store_int(_store_value(data, "next_run_at_ms"), None),
            last_run_at_ms=_store_int(_store_value(data, "last_run_at_ms"), None),
            last_status=_store_value(data, "last_status"),
            last_error=_store_value(data, "last_error"),
            run_history=[
                record
                if isinstance(record, CronRunRecord)
                else CronRunRecord.from_store_dict(cast(dict[str, Any], record))
                for record in history
                if isinstance(record, (dict, CronRunRecord))
            ],
        )


@dataclass
class CronJob:
    """A scheduled job."""
    id: str
    name: str
    enabled: bool = True
    schedule: CronSchedule = field(default_factory=lambda: CronSchedule(kind="every"))
    payload: CronPayload = field(default_factory=CronPayload)
    state: CronJobState = field(default_factory=CronJobState)
    created_at_ms: int = 0
    updated_at_ms: int = 0
    delete_after_run: bool = False

    @classmethod
    def from_dict(cls, kwargs: dict[str, Any]) -> CronJob:
        state_kwargs = dict(cast(dict[str, Any], kwargs.get("state", {})))
        state_kwargs["run_history"] = [
            record
            if isinstance(record, CronRunRecord)
            else CronRunRecord(**cast(dict[str, Any], record))
            for record in cast(list[object], state_kwargs.get("run_history", []))
        ]
        kwargs["schedule"] = CronSchedule(
            **cast(dict[str, Any], kwargs.get("schedule", {"kind": "every"}))
        )
        kwargs["payload"] = CronPayload(**cast(dict[str, Any], kwargs.get("payload", {})))
        kwargs["state"] = CronJobState(**state_kwargs)
        return cls(**cast(Any, kwargs))

    @classmethod
    def from_store_dict(cls, data: dict[str, Any]) -> CronJob:
        """Load a job from jobs.json (camelCase with snake_case fallbacks)."""
        return cls(
            id=data["id"],
            name=data["name"],
            enabled=data.get("enabled", True),
            schedule=CronSchedule.from_store_dict(data["schedule"]),
            payload=CronPayload.from_store_dict(data.get("payload") or {}),
            state=CronJobState.from_store_dict(data.get("state") or {}),
            created_at_ms=_store_int(_store_value(data, "created_at_ms", 0)),
            updated_at_ms=_store_int(_store_value(data, "updated_at_ms", 0)),
            delete_after_run=bool(_store_value(data, "delete_after_run", False)),
        )

    def to_store_dict(self) -> dict[str, Any]:
        """Project only jobs.json fields; nested caller-owned metadata keeps its original keys."""
        return {
            **_store_fields(self, "id", "name", "enabled"),
            "schedule": _store_fields(self.schedule, "kind", "at_ms", "every_ms", "expr", "tz"),
            "payload": _store_fields(
                self.payload, "kind", "message", "deliver", "channel", "to", "channel_meta",
                "session_key", "origin_channel", "origin_chat_id", "origin_metadata", "binding_version",
            ),
            "state": {
                **_store_fields(self.state, "next_run_at_ms", "last_run_at_ms", "last_status", "last_error"),
                "runHistory": [
                    _store_fields(run, "run_at_ms", "status", "duration_ms", "error", "run_id", "session_key")
                    for run in self.state.run_history
                ],
            },
            **_store_fields(self, "created_at_ms", "updated_at_ms", "delete_after_run"),
        }


@dataclass
class CronStore:
    """Persistent store for cron jobs."""
    version: int = 1
    jobs: list[CronJob] = field(default_factory=list)
