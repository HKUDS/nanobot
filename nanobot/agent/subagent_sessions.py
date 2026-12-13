from __future__ import annotations

import math
import time
from collections.abc import Callable, Sequence
from typing import Any, TypeVar, cast

from loguru import logger
from pydantic import TypeAdapter, ValidationError

from nanobot.agent.subagent_status import SubagentSessionError as SubagentSessionError
from nanobot.agent.subagent_status import SubagentStatus
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.manager import (
    Session,
    SessionManager,
    SessionMetadataPayload,
    SessionPolicy,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY, SessionType

SUBAGENT = SessionType("subagent", needs_handle=False, public_history=False)
TASK_METADATA_KEY = "subagent_task"
_STATUS = TypeAdapter(SubagentStatus)
_ACTIVE_STATES = {"queued", "running", "stopping"}
_T = TypeVar("_T")


class SubagentSessions:
    """Use the common session store; keep task access owned by the parent."""

    def __init__(self, sessions: SessionManager):
        self.sessions = sessions
        sessions.types.register(SUBAGENT)

    @staticmethod
    def key(task_id: str, owner: str | None = None) -> str:
        channel, sep, _ = (owner or "").partition(":")
        return f"{channel}:{task_id}" if sep and channel == "websocket" else f"subagent:{task_id}"

    @staticmethod
    def channel(session_key: str) -> str:
        return session_key.partition(":")[0]

    def exists(self, owner: str) -> bool:
        return (
            self.sessions.get_cached_metadata(owner) is not None
            or self.sessions.read_session_metadata(owner) is not None
        )

    def contains(self, task_id: str, owner: str) -> bool:
        key = self.key(task_id, owner)
        metadata = self.sessions.get_cached_metadata(key)
        if metadata is None:
            metadata = (self.sessions.read_session_metadata(key) or {}).get("metadata", {})
        return (
            metadata.get(PARENT_SESSION_KEY) == owner
            and TASK_METADATA_KEY in metadata
        )

    @staticmethod
    def _payload(status: SubagentStatus) -> dict[str, Any]:
        return {
            **_STATUS.dump_python(status, mode="json", exclude={"started_at", "finished_at"}),
            "elapsed_seconds": status.as_dict()["elapsed_seconds"],
        }

    async def create(
        self,
        status: SubagentStatus,
        *,
        policy: SessionPolicy | None = None,
        workspace_scope_metadata: dict[str, Any] | None = None,
    ) -> Session:
        metadata: dict[str, Any] = {
            SESSION_TYPE_KEY: SUBAGENT.name,
            TASK_METADATA_KEY: self._payload(status),
        }
        if workspace_scope_metadata is not None:
            metadata[WORKSPACE_SCOPE_METADATA_KEY] = dict(workspace_scope_metadata)
        return await self.sessions.state.create_child(
            status.owner, self.key(status.task_id, status.owner),
            metadata=metadata,
            content=status.task_description, policy=policy or SessionPolicy(),
        )

    async def save(self, status: SubagentStatus) -> bool:
        try:
            await self.sessions.state.update_metadata(
                self.key(status.task_id, status.owner), {TASK_METADATA_KEY: self._payload(status)},
            )
        except SessionConflictError:
            return False
        return True

    async def promote(
        self,
        task_id: str,
        owner: str,
        *,
        title: str | None = None,
        workspace_scope_metadata: dict[str, Any] | None = None,
    ) -> tuple[str, SubagentStatus]:
        """Promote an owned persistent subagent session in-place into a public WebUI chat."""
        key = self.key(task_id, owner)
        header = await self.sessions.state.read_header(key)
        if header is None:
            raise SessionConflictError("task unavailable")
        if not header.policy.persist:
            raise SubagentSessionError("temporary task cannot be opened as a saved chat")
        cleaned_title = title.strip() if isinstance(title, str) and title.strip() else None

        def _apply(metadata: dict[str, Any]) -> SubagentStatus:
            status = self._status_from_metadata(task_id, owner, metadata)
            if status is None:
                raise SessionConflictError("task unavailable")
            metadata.pop(SESSION_TYPE_KEY, None)
            metadata["webui"] = True
            if cleaned_title and not metadata.get("title"):
                metadata["title"] = cleaned_title
            if workspace_scope_metadata is not None and WORKSPACE_SCOPE_METADATA_KEY not in metadata:
                metadata[WORKSPACE_SCOPE_METADATA_KEY] = dict(workspace_scope_metadata)
            return status

        status, _ = await self.sessions.state.mutate_metadata(key, _apply)
        return key, status

    def status(self, task_id: str, owner: str) -> SubagentStatus | None:
        key = self.key(task_id, owner)
        payload = self.sessions.read_session_metadata(key)
        if payload is None:
            metadata = self.sessions.get_cached_metadata(key)
            payload = {"metadata": metadata} if metadata is not None else None
        if payload is None:
            return None
        metadata = payload.get("metadata", {})
        return self._status_from_metadata(task_id, owner, metadata)

    @staticmethod
    def _status_from_metadata(
        task_id: str, owner: str, metadata: dict[str, Any],
    ) -> SubagentStatus | None:
        if metadata.get(PARENT_SESSION_KEY) != owner or TASK_METADATA_KEY not in metadata:
            return None
        raw: object = metadata.get(TASK_METADATA_KEY)
        if not isinstance(raw, dict):
            raise SubagentSessionError("invalid task session metadata")
        value = cast(dict[str, object], raw)
        elapsed = value.get("elapsed_seconds")
        if (not isinstance(elapsed, (int, float)) or isinstance(elapsed, bool)
                or not math.isfinite(elapsed) or elapsed < 0):
            raise SubagentSessionError("invalid task duration")
        now = time.monotonic()
        try:
            status = _STATUS.validate_python({
                **value, "started_at": now - elapsed,
                "finished_at": now if value.get("completed_at") is not None else None,
            })
        except ValidationError as exc:
            raise SubagentSessionError("invalid task session metadata") from exc
        if status.owner != owner or status.task_id != task_id:
            raise SubagentSessionError("invalid task ownership")
        return status

    def load(self, owner: str) -> dict[str, SubagentStatus]:
        return self._statuses(owner, self.sessions.list_child_session_metadata(owner))

    def load_turns(self, owner: str, *, turn_ids: Sequence[str]) -> dict[str, SubagentStatus]:
        """Read subagent headers attributed to the requested parent turns."""
        return self._statuses(
            owner, self.sessions.list_subagent_session_metadata(owner, turn_ids=turn_ids),
        )

    def load_tracked(self, owner: str, task_ids: Sequence[str]) -> dict[str, SubagentStatus]:
        """Read already observed tasks in one query when they fall outside the loaded turns."""
        return self._statuses(
            owner, self.sessions.read_child_session_metadata(
                owner, [self.key(task_id, owner) for task_id in task_ids],
            ),
        )

    def _statuses(
        self, owner: str, rows: Sequence[SessionMetadataPayload],
    ) -> dict[str, SubagentStatus]:
        result: dict[str, SubagentStatus] = {}
        for row in rows:
            key = row["key"]
            task_id = key.partition(":")[2]
            if not task_id or key != self.key(task_id, owner):
                continue
            status = self._status_from_metadata(task_id, owner, row["metadata"])
            if status is not None:
                result[task_id] = status
        return result

    def read_batch(self, operation: Callable[[], _T]) -> _T:
        """Share one store connection across the reads of a single request."""
        return self.sessions.read_batch(operation)

    async def interrupt_pending(self) -> None:
        """Seal abandoned work after the gateway acquires execution ownership."""
        for key, metadata in await self.sessions.state.typed_session_headers(SUBAGENT.name):
            owner = metadata.get(PARENT_SESSION_KEY)
            task_id = key.partition(":")[2]
            if not isinstance(owner, str) or not task_id or key != self.key(task_id, owner):
                continue
            try:
                status = self._status_from_metadata(task_id, owner, metadata)
                if status is None or status.state not in _ACTIVE_STATES:
                    continue
                status.state = status.phase = "interrupted"
                status.revision += 1
                status.stop_reason = "host_restarted"
                status.finished_at = time.monotonic()
                status.completed_at = time.time()
                status.partial = bool(status.result)
                status.tool_events = []
                await self.save(status)
            except (OSError, SubagentSessionError):
                logger.exception("Could not recover subagent session {}", key)
