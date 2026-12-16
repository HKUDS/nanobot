from __future__ import annotations

import asyncio
import sqlite3
import threading
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from copy import deepcopy
from dataclasses import dataclass, fields, replace
from datetime import datetime
from typing import Any, Literal, TypeVar, cast

from nanobot.bus.events import INBOUND_META_TURN_ID, InboundMessage
from nanobot.session.display_history import HistoryFact, HistoryKind, HistoryReader
from nanobot.session.keys import is_dream_session
from nanobot.session.manager import (
    EDIT_RECEIPT_KEY,
    GENERATION_HISTORY_KEYS,
    Session,
    SessionIdentity,
    SessionPolicy,
    fork_session,
)
from nanobot.session.snapshot_capacity import snapshot_capacity
from nanobot.session.sqlite_store import SessionConflictError, SqliteSessionStore
from nanobot.session.summary import session_summary_from_metadata
from nanobot.session.types import PARENT_SESSION_KEY, SessionTypes
from nanobot.utils.cancellation import shield_and_drain

_T = TypeVar("_T")
_PENDING_KEY = "pending_user_turn"
_CHECKPOINT_KEY = "runtime_checkpoint"
_RESERVED_KEYS = frozenset({_PENDING_KEY, _CHECKPOINT_KEY, "pending_user_followups"})
_DEFAULT_CAPACITY = 64
_DEFAULT_WORKERS = 4


InputLocator = Callable[[Session, HistoryReader], tuple[int, int, int, HistoryFact]]
HistoryScope = bool | Literal["replay"]


def _copy_checkpoint_value(value: object) -> object:
    """Copy the recovery tree without dispatching deepcopy for every message key and string."""
    if type(value) is str or value is None:
        return value
    if type(value) is dict:
        return _copy_checkpoint(cast("dict[str, object]", value))
    if type(value) is list:
        return [_copy_checkpoint_value(item) for item in cast("list[object]", value)]
    return deepcopy(value)


def _copy_checkpoint(payload: Mapping[str, object]) -> dict[str, object]:
    return {key: _copy_checkpoint_value(value) for key, value in payload.items()}


@dataclass(slots=True)
class _CachedSession:
    session: Session
    # Oldest revision whose archived prefix is known to have survived every write since.
    prefix_since: int

    def matches(self, header: Session, *, revision_delta: int = 0) -> bool:
        return self.session.generation == header.generation and self.session.revision + revision_delta == header.revision


class EditError(ValueError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class SessionOperationQueueFullError(RuntimeError):
    """The bounded session owner cannot admit another operation."""


class SessionState:
    """Own session mutations and their storage boundary.

    Operations load and change private state under the store transaction lock.
    Only detached reads leave this boundary. Model calls, tool execution, and
    event publication must happen outside these short operations.
    One writer queues logical mutations; readers use separate worker connections.
    Ordered operations retain key and barrier ordering; display snapshots can
    read already committed metadata. Physical archive maintenance is opportunistic
    and commits only if the store still finds the same eligible data.
    """

    def __init__(
        self, store: SqliteSessionStore, *, capacity: int = _DEFAULT_CAPACITY,
        workers: int = _DEFAULT_WORKERS,
        on_delete: Callable[[str], None] | None = None,
        types: SessionTypes | None = None,
        generation_exclusions: set[str] | None = None,
    ) -> None:
        if capacity < 1:
            raise ValueError("session operation capacity must be positive")
        if workers < 1:
            raise ValueError("session operation worker count must be positive")
        self._types = types if types is not None else SessionTypes()
        self._generation_exclusions: set[str] = (
            generation_exclusions if generation_exclusions is not None else set()
        )
        self._store = store
        self._on_delete = on_delete
        self._snapshot_capacity = snapshot_capacity()
        self._snapshots: OrderedDict[str, _CachedSession] = OrderedDict()
        self._transients: dict[str, Session] = {}
        self._policies: dict[str, SessionPolicy] = {}
        # Process-local deletion tombstones reject late key-only mutations. An
        # explicit create/get/reset/import starts a new generation and clears it.
        self._retired: set[str] = set()
        self._cache_lock = threading.RLock()
        self._capacity = capacity
        self._admitted = 0
        self._key_tails: dict[str, asyncio.Task[Any]] = {}
        self._global_tail: asyncio.Task[Any] | None = None
        self._pending: set[asyncio.Task[Any]] = set()
        self._connections: list[sqlite3.Connection] = []
        self._worker = ThreadPoolExecutor(
            max_workers=min(workers, capacity),
            thread_name_prefix="session-read",
        )
        self._writer = ThreadPoolExecutor(
            max_workers=1,
            thread_name_prefix="session-write",
        )
        self._closed = False
        # Import completion is permanent; archive contents are never cached.
        self._archives_imported = False
        self._close_task: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    @property
    def is_bound(self) -> bool:
        """Whether runtime operations have claimed this state owner."""
        return self._loop is not None

    @property
    def bound_loop(self) -> asyncio.AbstractEventLoop | None:
        return self._loop

    def _bind_loop(self) -> None:
        loop = asyncio.get_running_loop()
        if self._loop is None:
            self._loop = loop
        elif self._loop is not loop:
            raise RuntimeError("session state belongs to a different event loop")

    def _worker_operation(self, operation: Callable[[], _T]) -> _T:
        connection = self._store.worker_connection()
        with self._cache_lock:
            if connection not in self._connections:
                self._connections.append(connection)
        return operation()

    async def _run_operation(self, operation: Callable[[], _T], *, write: bool) -> _T:
        return await asyncio.get_running_loop().run_in_executor(
            self._writer if write else self._worker, self._worker_operation, operation,
        )

    async def _execute(
        self,
        key: str | Sequence[str] | None,
        operation: Callable[[], _T],
        *,
        operation_name: str | None = None,
        write: bool = True,
        barrier: bool = True,
    ) -> _T:
        async def run() -> _T:
            return await self._run_operation(operation, write=write)

        return await self._submit(
            key, run, operation_name=operation_name or getattr(operation, "__name__", "session operation"),
            barrier=barrier,
        )

    async def _submit(
        self,
        key: str | Sequence[str] | None,
        operation: Callable[[], Awaitable[_T]],
        *,
        operation_name: str,
        barrier: bool = True,
    ) -> _T:
        self._bind_loop()
        name = operation_name
        if key is None:
            keys: tuple[str, ...] = ()
            session_label = "<all>"
        elif isinstance(key, str):
            keys = (key,)
            session_label = key
        else:
            keys = tuple(sorted(set(key)))
            if not keys:
                raise ValueError("session operation requires at least one key")
            session_label = ",".join(keys)
        if self._closed:
            raise RuntimeError(
                f"session state is closed: operation={name} session={session_label!r}"
            )
        if self._admitted >= self._capacity:
            raise SessionOperationQueueFullError(
                f"session operation queue is full: operation={name} "
                f"session={session_label!r} capacity={self._capacity}"
            )

        self._admitted += 1
        if key is None and not barrier:
            predecessors = ()
        else:
            # Committed-snapshot readers belong to the shutdown drain, not the ordering chain.
            if key is None:
                ordered = list(self._key_tails.values())
            else:
                ordered = [self._key_tails[item] for item in keys if item in self._key_tails]
            if self._global_tail is not None:
                ordered.append(self._global_tail)
            predecessors = tuple(dict.fromkeys(ordered))

        async def run() -> _T:
            try:
                if predecessors:
                    await asyncio.gather(
                        *(asyncio.shield(predecessor) for predecessor in predecessors),
                        return_exceptions=True,
                    )
                return await operation()
            finally:
                self._admitted -= 1
                for item in keys:
                    if self._key_tails.get(item) is task:
                        self._key_tails.pop(item, None)
                if self._global_tail is task:
                    self._global_tail = None

        task = asyncio.create_task(run())
        if key is None and barrier:
            self._global_tail = task
        else:
            for item in keys:
                self._key_tails[item] = task
        self._pending.add(task)
        try:
            return await shield_and_drain(task)
        finally:
            self._pending.discard(task)

    async def aclose(self) -> None:
        """Reject new operations and drain accepted work without swallowing caller cancellation."""
        self._bind_loop()
        self._closed = True

        async def close() -> None:
            if self._pending:
                await asyncio.gather(*tuple(self._pending), return_exceptions=True)

            def shutdown() -> None:
                self._worker.shutdown(wait=True)
                self._writer.shutdown(wait=True)
                # All SQL users have exited. Each owner closes only connections
                # created by its own executor threads, never another owner's.
                for connection in self._connections:
                    connection.close()
                self._connections.clear()

            await asyncio.to_thread(shutdown)

        if self._close_task is None:
            self._close_task = asyncio.create_task(close())
        # A timeout may stop waiting for shutdown, but it must not cancel the
        # drain itself. Unlike an admitted mutation, close has no commit result
        # that must delay cancellation of its caller.
        await asyncio.shield(self._close_task)

    def _change(
        self,
        key: str,
        change: Callable[[Session], _T],
        *,
        history: HistoryScope = True,
        baseline: Session | None = None,
        create_if_missing: bool = False,
    ) -> _T:
        # Hold the cross-process lock across read/modify/write, not just the write.
        # No live cache can expose uncommitted changes if validation or I/O fails.
        def commit() -> tuple[Session, _T, bool, int]:
            session = self._load(key, history=history, baseline=baseline)
            if session is None:
                if not create_if_missing:
                    raise SessionConflictError("session does not exist")
                with self._cache_lock:
                    self._retired.discard(key)
                session = Session(key=key)
            before = list(session.messages)
            result = change(session)
            publish_history = bool(history)
            message_start = session.message_offset
            if not history and session.persisted and session.policy.persist:
                self._store.replace_metadata(key, session.metadata, updated_at=session.updated_at)
                session.revision += 1
            else:
                message_start += self._changed_start(before, session.messages)
                self._commit(session, message_start=message_start)
                publish_history = True
            return session, result, publish_history, message_start

        session, result, publish_history, message_start = self._store.run_write(commit)
        self._publish(session, history=publish_history, message_start=message_start)
        if isinstance(result, Session):
            # Only import returns a session; it must not expose the committed records.
            return cast(_T, self._draft(result))
        return result

    @staticmethod
    def _working(session: Session) -> Session:
        """Copy mutable headers and the list, sharing only owner-private message records."""
        return replace(session, _baseline=None, messages=list(session.messages),
                       metadata=deepcopy(session.metadata), provider_state=deepcopy(session.provider_state))

    def _load(
        self, key: str, *, history: HistoryScope = True, baseline: Session | None = None,
    ) -> Session | None:
        with self._cache_lock:
            transient = self._transients.get(key)
            if transient is not None:
                return self._working(transient)
        def load() -> Session | None:
            header = self._store.load(key, history=False)
            if header is None or not history:
                return header
            with self._cache_lock:
                entry = self._snapshots.get(key)
                if entry is not None and not entry.matches(header):
                    entry = None
                # Prefer the validated boundary, not a possibly corrupt header offset.
                archived = entry.session.last_archived if entry else header.last_archived
                offset = max(0, archived) if history == "replay" else 0
                if baseline is not None:
                    offset = baseline.message_offset
                    if baseline.generation != header.generation:
                        raise SessionConflictError("session was reset")
                    prefix_known = header.revision == baseline.revision or (
                        entry is not None and entry.prefix_since <= baseline.revision
                    )
                    if offset and (archived < offset or not prefix_known):
                        raise SessionConflictError("session history changed")
                if entry and entry.session.message_offset <= offset:
                    self._snapshots.move_to_end(key)
                    cached = entry.session
                    return replace(header, messages=cached.messages[offset - cached.message_offset:],
                                   last_consolidated=archived, _message_offset=offset)
            loaded = self._store.load_message_window(header, offset)
            if baseline is not None and loaded.message_offset != offset:
                raise SessionConflictError("session history changed")
            return loaded

        session = self._store.run_read(load)
        with self._cache_lock:
            policy = self._policies.get(key)
        if session is not None and policy is not None:
            session.policy = policy
        return session

    @staticmethod
    def _changed_start(before: list[dict[str, Any]], after: list[dict[str, Any]]) -> int:
        return next((i for i, (old, new) in enumerate(zip(before, after)) if old != new),
                    min(len(before), len(after)))

    @staticmethod
    def _copy_changed_messages(
        source: list[dict[str, Any]], owned: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Reuse this owner's unchanged records and detach replacements from the source."""
        return [owned[i] if i < len(owned) and message == owned[i] else deepcopy(message)
                for i, message in enumerate(source)]

    def _commit(self, session: Session, *, message_start: int = 0) -> None:
        raw = replace(session, _baseline=None)
        if session.policy.persist:
            self._store.save(raw, message_start=message_start)
            session.revision = raw.revision
            session.persisted = raw.persisted
        else:
            with self._cache_lock:
                self._transients[session.key] = self._working(raw)

    def _publish(
        self, session: Session, *, history: bool = True, message_start: int | None = None,
        owned_header: bool = False,
    ) -> None:
        """Publish owner-private records only after the enclosing transaction committed."""
        with self._cache_lock:
            cached = self._snapshots.get(session.key)
            if not history:
                if cached is None or not cached.matches(session, revision_delta=1):
                    self._snapshots.pop(session.key, None)
                    return
                updated = replace(
                    session,
                    metadata=session.metadata if owned_header else deepcopy(session.metadata),
                    provider_state=session.provider_state if owned_header else deepcopy(session.provider_state),
                    messages=cached.session.messages, last_consolidated=cached.session.last_consolidated,
                    _message_offset=cached.session.message_offset,
                )
                self._snapshots[session.key] = replace(cached, session=updated)
                self._snapshots.move_to_end(session.key)
                return

            prefix_since = session.revision
            if cached is not None and cached.matches(session):
                if cached.session.message_offset <= session.message_offset:
                    # Runtime policy can change without a storage revision.
                    if cached.session.policy != session.policy:
                        cached.session = replace(cached.session, policy=session.policy)
                    self._snapshots.move_to_end(session.key)
                    return
                prefix_since = cached.prefix_since
            elif (
                cached is not None and cached.matches(session, revision_delta=1)
                and message_start is not None and message_start >= cached.session.last_archived
                and session.last_archived >= cached.session.last_archived
            ):
                prefix_since = cached.prefix_since

            self._snapshots[session.key] = _CachedSession(self._working(session), prefix_since)
            self._snapshots.move_to_end(session.key)
            if len(self._snapshots) > self._snapshot_capacity:
                self._snapshots.popitem(last=False)

    @staticmethod
    def _draft(
        session: Session, *, present: bool = True, previous: Session | None = None,
    ) -> Session:
        raw = replace(session, _baseline=None)
        if previous is None or previous.message_offset != raw.message_offset:
            draft = deepcopy(raw)
        else:
            # Retain records already owned by this caller; copy only merged changes.
            messages = SessionState._copy_changed_messages(raw.messages, previous.messages)
            draft = replace(raw, messages=messages, metadata=deepcopy(raw.metadata),
                            provider_state=deepcopy(raw.provider_state))
        draft._baseline = raw  # pyright: ignore[reportPrivateUsage]
        draft.persisted = present
        return draft

    def _cached_view(self, key: str) -> Session | None:
        with self._cache_lock:
            transient = self._transients.get(key)
            if transient is not None:
                return transient
            entry = self._snapshots.get(key)
            if entry is not None:
                self._snapshots.move_to_end(key)
                return entry.session
            return None

    def peek(self, key: str) -> Session | None:
        """Return a detached full committed view without storage I/O."""
        session = self._cached_view(key)
        # Published records are replaced, never mutated. Copying a stable view
        # outside the lock lets narrow controls read while history is detached.
        # Partial replay windows are never exposed as full snapshots.
        if session is None or session.message_offset > 0:
            return None
        return self._draft(session)

    def peek_metadata(self, key: str) -> dict[str, Any] | None:
        """Return detached committed metadata without copying conversation history."""
        session = self._cached_view(key)
        return deepcopy(session.metadata) if session is not None else None

    def peek_identity(self, key: str) -> SessionIdentity | None:
        """Read immutable identity and policy without copying history or checkpoints."""
        session = self._cached_view(key)
        return SessionIdentity(session.generation, session.policy) if session is not None else None

    def peek_header(self, key: str) -> Session | None:
        """Read cached policy and metadata without detaching message history."""
        session = self._cached_view(key)
        return self._header(session) if session is not None else None

    @staticmethod
    def _header(session: Session) -> Session:
        header = replace(
            session, messages=[], metadata=deepcopy(session.metadata),
            provider_state=None, _baseline=None, _message_offset=0,
        )
        header.last_archived = session.last_archived
        return header

    async def set_policy(self, key: str, policy: SessionPolicy) -> None:
        """Configure runtime privacy and tools for an existing durable session."""
        if not policy.persist:
            raise ValueError("use register_transient for non-persistent sessions")

        def configure() -> None:
            session = self._load(key)
            if session is None or not session.policy.persist:
                raise ValueError("policy requires an existing durable session")
            with self._cache_lock:
                self._policies[key] = policy
            session.policy = policy
            self._publish(session)

        await self._execute(key, configure)

    async def register_transient(
        self, key: str, *, disabled_tools: frozenset[str] = frozenset(),
    ) -> Session:
        """Create an owner-held non-persistent session for a temporary conversation."""
        def register() -> Session:
            session = Session(key=key, policy=SessionPolicy(
                persist=False, log_content=False, disabled_tools=disabled_tools,
            ))
            with self._cache_lock:
                if key in self._transients:
                    raise SessionConflictError("transient session already exists")
                self._retired.discard(key)
                self._transients[key] = session
            return self._draft(session)

        return await self._execute(key, register, operation_name="register_transient")

    async def read(self, key: str) -> Session | None:
        """Return a detached view of committed state; edits do not write through."""
        return await self._execute(key, lambda: self._read_view(key, True), operation_name="read", write=False)

    async def read_replay(self, key: str) -> Session | None:
        """Return a detached turn draft covering only the replayable unarchived suffix."""
        return await self._execute(key, lambda: self._read_view(key, "replay"), operation_name="read_replay", write=False)

    async def read_header(self, key: str) -> Session | None:
        """Read committed identity and metadata without creating a session."""
        return await self._execute(key, lambda: self._read_view(key, False), operation_name="read_header", write=False)

    def _view(self, session: Session, history: HistoryScope) -> Session:
        if not history:
            return self._header(session)
        self._publish(session)
        return self._draft(session)

    def _read_view(self, key: str, history: HistoryScope) -> Session | None:
        session = self._load(key, history=history)
        return self._view(session, history) if session is not None else None

    async def get(self, key: str) -> Session:
        """Read an existing conversation; create missing state on the writer."""
        return await self._get(key, history=True)

    async def get_replay(self, key: str) -> Session:
        """Read the replayable unarchived suffix, or create missing state on the writer."""
        return await self._get(key, history="replay")

    async def get_header(self, key: str) -> Session:
        """Read or create a header for controls, without issuing a turn draft."""
        return await self._get(key, history=False)

    async def _get(self, key: str, *, history: HistoryScope) -> Session:
        def create() -> Session:
            def commit() -> tuple[Session, bool]:
                session = self._load(key, history=history)
                created = session is None
                if session is None:
                    with self._cache_lock:
                        self._retired.discard(key)
                    session = Session(key=key)
                    self._commit(session)
                return session, created

            session, created = self._store.run_write(commit)
            if created and not history:
                self._publish(session)
            return self._view(session, history)

        async def get() -> Session:
            session = await self._run_operation(lambda: self._read_view(key, history), write=False)
            if session is None:
                session = await self._run_operation(create, write=True)
            return session

        operation_name = (
            "get" if history is True else ("get_replay" if history == "replay" else "get_header")
        )
        return await self._submit(key, get, operation_name=operation_name)

    async def create_child(
        self, parent_key: str, key: str, *, metadata: Mapping[str, Any],
        content: str | None = None, policy: SessionPolicy,
    ) -> Session:
        """Establish a child and its parent before execution leaves the owner."""
        values = deepcopy(dict(metadata))

        def create() -> Session:
            def write() -> Session:
                parent = self._load(parent_key, history=False)
                if parent is None:
                    with self._cache_lock:
                        if parent_key in self._retired:
                            raise SessionConflictError("parent session was deleted")
                    parent = Session(key=parent_key, policy=policy)
                    self._commit(parent)
                effective = SessionPolicy(
                    persist=parent.policy.persist and policy.persist,
                    log_content=parent.policy.log_content and policy.log_content,
                    disabled_tools=parent.policy.disabled_tools | policy.disabled_tools,
                )
                child = Session(key=key, policy=effective, metadata=values)
                child.metadata[PARENT_SESSION_KEY] = parent_key
                if content is not None:
                    child.add_message("user", content)
                self._commit(child)
                return child

            child = self._store.run_write(write)
            if child.policy.persist and (not child.policy.log_content or child.policy.disabled_tools):
                with self._cache_lock:
                    self._policies[key] = child.policy
            self._publish(child)
            return self._draft(child)

        return await self._execute((parent_key, key), create, operation_name="create_child")

    async def is_private(self, key: str) -> bool:
        """Return whether *key* currently refers to a non-public (background) session."""
        header = self.peek_header(key) or await self.read_header(key)
        return header is not None and not self._types.public_history(header.metadata)

    @staticmethod
    def _refresh(draft: Session, fresh: Session) -> None:
        for item in fields(Session):
            setattr(draft, item.name, getattr(fresh, item.name))

    @staticmethod
    def _matches_turn_history(current: Session, baseline: Session) -> bool:
        if current.message_offset == baseline.message_offset:
            return current.messages == baseline.messages
        start = baseline.message_offset - current.message_offset
        return (start > 0 and current.total_message_count == baseline.total_message_count
                and current.messages[start:] == baseline.messages)

    def _merge_turn_history(self, current: Session, baseline: Session, draft: Session) -> bool:
        """Merge transcript edits; return whether the draft can publish its model context."""
        if self._matches_turn_history(current, baseline):
            if draft.messages != baseline.messages:
                current.messages = self._copy_changed_messages(draft.messages, current.messages)
            return True
        if draft.messages != baseline.messages:
            boundary = len(baseline.messages)
            if draft.messages[:boundary] != baseline.messages or current.messages[:boundary] != baseline.messages:
                raise SessionConflictError("session history changed")
            current.messages = current.messages + deepcopy(draft.messages[boundary:])
            # Neither model saw the joined transcript.
            current.invalidate_model_context()
        return False

    def _apply_turn(self, draft: Session) -> tuple[Session, int]:
        from nanobot.session.recovery import PENDING_FOLLOWUPS_KEY, acknowledge_pending_followups

        baseline = draft._baseline  # pyright: ignore[reportPrivateUsage]
        if baseline is None:
            raise ValueError("session changes require an owner-issued draft")
        if draft.message_offset != baseline.message_offset:
            raise SessionConflictError("session history window changed")
        loaded = self._load(draft.key, baseline=baseline)
        if (draft.persisted or not draft.policy.persist) and loaded is None:
            raise SessionConflictError("session was deleted")
        current = loaded or Session(key=draft.key, created_at=baseline.created_at, generation=baseline.generation)
        before_messages = current.messages
        if loaded is not None and (
            current.generation != baseline.generation
        ):
            raise SessionConflictError("session was reset")
        metadata_keys = (baseline.metadata.keys() | draft.metadata.keys()) - {PENDING_FOLLOWUPS_KEY}
        fields_to_merge = ["last_consolidated"]
        if self._merge_turn_history(current, baseline, draft):
            fields_to_merge.append("provider_state")
        else:
            metadata_keys.discard("_last_usage")
            metadata_keys.discard("_archive_input_digest")
        missing = object()
        for key in metadata_keys:
            before = baseline.metadata.get(key, missing)
            after = draft.metadata.get(key, missing)
            if before == after:
                continue
            existing = current.metadata.get(key, missing)
            if existing != before and existing != after:
                raise SessionConflictError(f"turn metadata changed: {key}")
            if after is missing:
                current.metadata.pop(key, None)
            else:
                current.metadata[key] = deepcopy(after)
        for name in fields_to_merge:
            before, after = getattr(baseline, name), getattr(draft, name)
            if before != after:
                existing = getattr(current, name)
                if existing != before and existing != after:
                    raise SessionConflictError(f"session {name} changed")
                setattr(current, name, deepcopy(after))
        acknowledge_pending_followups(current, draft.consumed_followup_ids)
        current.policy = draft.policy
        current.updated_at = max(current.updated_at, draft.updated_at)
        return current, current.message_offset + self._changed_start(before_messages, current.messages)

    async def _submit_draft(self, draft: Session) -> None:
        def commit() -> Session:
            # The caller owns this draft and awaits settlement before using it again.
            def write() -> tuple[Session, int]:
                current, message_start = self._apply_turn(draft)
                self._commit(current, message_start=message_start)
                return current, message_start

            current, message_start = self._store.run_write(write)
            self._publish(current, message_start=message_start)
            return self._draft(current, previous=draft)
        fresh = await self._execute(draft.key, commit)
        self._refresh(draft, fresh)

    async def mutate_metadata(
        self,
        key: str,
        change: Callable[[dict[str, Any]], _T],
        *,
        expected_generation: str | None = None,
        create_if_missing: bool = False,
    ) -> tuple[_T, dict[str, Any]]:
        """Run a synchronous metadata command inside one short transaction."""
        def commit() -> tuple[_T, dict[str, Any]]:
            def write() -> tuple[Session, _T, bool]:
                session = self._load(key, history=False)
                if session is None:
                    with self._cache_lock:
                        retired = key in self._retired
                    if retired or not create_if_missing:
                        raise SessionConflictError("session does not exist")
                    session = Session(key=key)
                if expected_generation is not None and session.generation != expected_generation:
                    raise SessionConflictError("metadata command belongs to a replaced session")
                result = change(session.metadata)
                header_only = session.policy.persist and session.persisted
                if header_only:
                    self._store.replace_metadata(key, session.metadata)
                    session.revision += 1
                else:
                    self._commit(session)
                return session, result, header_only

            session, result, header_only = self._store.run_write(write)
            self._publish(session, history=not header_only)
            return deepcopy(result), deepcopy(session.metadata)
        return await self._execute(key, commit)

    async def open_with_metadata(
        self,
        key: str,
        updates: Mapping[str, Any],
        *,
        expected_generation: str | None = None,
        validate_existing: Callable[[Mapping[str, Any]], None] | None = None,
        on_create: Mapping[str, Any] | None = None,
        remove: tuple[str, ...] = (),
    ) -> tuple[str, bool]:
        """Open one generation and atomically validate and attach admission metadata."""
        values = deepcopy(dict(updates))
        initial = deepcopy(dict(on_create or {}))
        if _RESERVED_KEYS.intersection((*values, *initial, *remove)):
            raise ValueError("turn state must be changed through turn operations")

        def open_session() -> tuple[str, bool]:
            def write() -> tuple[Session, bool, bool]:
                session = self._load(key, history=False)
                created = session is None
                if created:
                    if expected_generation is not None:
                        raise SessionConflictError("session does not exist")
                    with self._cache_lock:
                        self._retired.discard(key)
                    session = Session(key=key, metadata=initial)
                elif (
                    expected_generation is not None
                    and session.generation != expected_generation
                ):
                    raise SessionConflictError("session admission belongs to a replaced session")
                if not created and validate_existing is not None:
                    validate_existing(session.metadata)
                for name in remove:
                    session.metadata.pop(name, None)
                session.metadata.update(values)
                header_only = session.policy.persist and session.persisted
                if header_only:
                    self._store.replace_metadata(key, session.metadata)
                    session.revision += 1
                else:
                    self._commit(session)
                return session, created, header_only

            session, created, header_only = self._store.run_write(write)
            self._publish(session, history=not header_only)
            return session.generation, created

        return await self._execute(key, open_session, operation_name="open_with_metadata")

    async def prepare_input(self, session: Session) -> None:
        """Commit the prepared input and recovery baseline before external execution."""
        await self._submit_draft(session)

    async def finish_turn(self, session: Session) -> None:
        """Commit the assembled transcript and clear its recovery checkpoint."""
        session.metadata.pop(_PENDING_KEY, None)
        session.metadata.pop(_CHECKPOINT_KEY, None)
        await self._submit_draft(session)

    async def restore_interruption(self, session: Session) -> None:
        """Commit a recovery decision against the version it classified."""
        await self._submit_draft(session)

    def _checkpoint_matches_history(self, current: Session, baseline: Session) -> bool:
        if current.policy.persist:
            if current.revision == baseline.revision:
                return True
            # A revision can change for a title edit alone. Compare the same window
            # as the draft, using the committed snapshot before going back to SQLite.
            cached = self._cached_view(current.key)
            if (cached is not None and cached.generation == current.generation
                    and cached.revision == current.revision and cached.message_offset <= baseline.message_offset):
                current = cached
            else:
                current = self._store.load_message_window(current, baseline.message_offset)
        return self._matches_turn_history(current, baseline)

    async def checkpoint_view(self, draft: Session, payload: Mapping[str, Any]) -> None:
        """Store a turn's recovery boundary without publishing unrelated draft edits."""
        baseline = draft._baseline  # pyright: ignore[reportPrivateUsage]
        generation = baseline.generation if baseline is not None else None
        def commit() -> Session:
            request = _copy_checkpoint(payload)

            def write() -> Session:
                # A checkpoint replaces the previous recovery record. Avoid reading and
                # decoding it again when the owner's snapshot still matches SQLite.
                cached = self._cached_view(draft.key)
                if (
                    cached is not None and cached.policy.persist
                    and self._store.read_version(draft.key) == (cached.generation, cached.revision)
                ):
                    current = replace(cached, messages=[], metadata=dict(cached.metadata))
                else:
                    current = self._load(draft.key, history=False)
                if current is None:
                    raise SessionConflictError("checkpoint requires accepted input")
                if current.generation != generation:
                    raise SessionConflictError("checkpoint belongs to a replaced session")
                # Only compaction advances the summary; tool and response phases retain it.
                previous = current.metadata.get(_CHECKPOINT_KEY)
                if isinstance(previous, dict) and "summary_checkpoint" in previous:
                    request.setdefault("summary_checkpoint", cast(dict[str, Any], previous)["summary_checkpoint"])
                current.metadata[_CHECKPOINT_KEY] = request
                if (
                    current.provider_state != draft.provider_state and baseline is not None
                    and self._checkpoint_matches_history(current, baseline)
                ):
                    current.provider_state = deepcopy(draft.provider_state)
                if not current.policy.persist:
                    self._commit(current)
                else:
                    self._store.save_runtime_checkpoint(current)
                return current

            current = self._store.run_write(write)
            self._publish(current, history=not current.policy.persist, owned_header=True)
            return current
        committed = await self._execute(draft.key, commit)
        # Only the checkpoint fields have committed; preserve other local changes.
        draft.metadata[_CHECKPOINT_KEY] = _copy_checkpoint(committed.metadata[_CHECKPOINT_KEY])
        if baseline is not None:
            metadata = {**baseline.metadata, _CHECKPOINT_KEY: committed.metadata[_CHECKPOINT_KEY]}
            next_revision = (
                committed.revision
                if committed.revision == baseline.revision + 1
                else baseline.revision
            )
            draft._baseline = replace(  # pyright: ignore[reportPrivateUsage]
                baseline,
                metadata=metadata,
                provider_state=committed.provider_state,
                revision=next_revision,
            )

    async def project_history(
        self, key: str, project: Callable[[HistoryReader], _T],
    ) -> _T:
        return await self._execute(
            key, lambda: self._store.project_history(key, project),
            operation_name="project_history", write=False,
        )

    async def append_history(
        self, key: str, facts: Sequence[HistoryFact], *, expected_generation: str | None,
        skip_invalid: bool = False,
    ) -> list[str]:
        """Serialize owned facts in the worker; None selects the current generation."""
        records = list(facts)
        return await self._execute(
            key,
            lambda: self._store.append_history(key, records, expected_generation=expected_generation,
                                               skip_invalid=skip_invalid),
            operation_name="append_history",
        )

    async def record_delivery(
        self,
        key: str,
        content: str,
        extra: Mapping[str, Any],
        *,
        expected_generation: str,
    ) -> None:
        """Append a delivery only to the existing generation it belongs to."""
        if not expected_generation:
            raise ValueError("delivery requires a session generation")
        values = deepcopy(dict(extra))

        def change(session: Session) -> None:
            if session.generation != expected_generation:
                raise SessionConflictError("delivery belongs to a replaced session")
            session.add_message("assistant", content, **values)
            session.invalidate_model_context()

        await self._execute(
            key,
            lambda: self._change(key, change, history="replay"),
            operation_name="record_delivery",
        )

    async def queue_followup(self, key: str, message: InboundMessage) -> str | None:
        from nanobot.session.recovery import record_pending_followup
        from nanobot.session.session_messages import session_message_input

        if message.channel != "websocket" and session_message_input(message) is None:
            return None

        payload = deepcopy(message)

        def commit() -> str | None:
            def write() -> tuple[Session, str | None, bool]:
                session = self._load(key, history=False)
                if session is None:
                    with self._cache_lock:
                        retired = key in self._retired
                    if retired or payload.require_existing_session or payload.session_generation is not None:
                        raise SessionConflictError("follow-up requires an existing session")
                    # The inbox can accept a second input before the first turn
                    # has loaded its session. Journal that input, but never revive
                    # a deleted generation or a discarded Temporary Chat.
                    session = Session(key=key)
                if payload.session_generation is not None and session.generation != payload.session_generation:
                    raise SessionConflictError("follow-up belongs to a replaced session")
                identifier = record_pending_followup(session, payload)
                header_only = session.policy.persist and session.persisted
                if header_only:
                    self._store.replace_metadata(key, session.metadata, updated_at=session.updated_at)
                    session.revision += 1
                else:
                    self._commit(session)
                return session, identifier, header_only

            session, identifier, header_only = self._store.run_write(write)
            self._publish(session, history=not header_only)
            return identifier

        return await self._execute(key, commit, operation_name="queue_followup")

    async def acknowledge_followups(self, key: str, identifiers: Sequence[str]) -> None:
        from nanobot.session.recovery import acknowledge_pending_followups

        values = tuple(identifiers)
        await self._execute(key, lambda: self._change(
            key, lambda session: acknowledge_pending_followups(session, values), history=False,
        ))

    async def commit_summary(
        self, source: Session, summary: str, *, archive_end: int,
    ) -> None:
        offset = source.message_offset
        local_end = archive_end - offset
        if not 0 <= local_end <= len(source.messages):
            raise ValueError("archive boundary is outside the loaded message window")
        prefix = deepcopy(source.messages[:local_end])

        def change(session: Session) -> None:
            if (session.generation != source.generation or session.last_archived != source.last_archived
                    or session.messages[:local_end] != prefix):
                raise SessionConflictError("summarized history was replaced")
            session.commit_summary_checkpoint(
                summary, insert_at=archive_end, last_active=source.updated_at,
            )
            if archive_end < source.total_message_count:
                # Count the inserted marker but not messages that arrived during compaction.
                session.metadata["_last_summary"]["captured_end"] = source.total_message_count + 1
            session.invalidate_model_context()

        await self._execute(
            source.key,
            lambda: self._change(source.key, change, baseline=source),
        )

    async def read_metadata(self, key: str) -> dict[str, Any] | None:
        def read() -> dict[str, Any] | None:
            with self._cache_lock:
                transient = self._transients.get(key)
                if transient is not None:
                    return {"key": key, "metadata": deepcopy(transient.metadata)}
            return cast(dict[str, Any] | None, self._store.read_metadata(key))
        return await self._execute(key, read, write=False)

    async def has_unarchived_messages(self, key: str) -> bool:
        """Check committed archive eligibility without returning a turn draft."""
        return await self._execute(
            key,
            lambda: self._store.has_unarchived_messages(key),
            operation_name="has_unarchived_messages",
            write=False,
        )

    async def _try_archive_operation(self, operation: Callable[[], _T], *, skipped: _T) -> _T:
        self._bind_loop()
        if self._closed or self._pending:
            return skipped
        # Compression can take longer than an ordinary session operation. Use
        # short-lived store connections off the foreground executors; count it
        # for shutdown, but never consume admission capacity or a key barrier.
        task = asyncio.create_task(asyncio.to_thread(operation))
        self._pending.add(task)
        try:
            return await shield_and_drain(task)
        finally:
            self._pending.discard(task)

    async def archive_candidates(self, cutoff: str) -> list[str]:
        """Discover cold work, or return an empty batch when the owner is busy."""
        return await self._try_archive_operation(lambda: self._store.archive_candidates(cutoff), skipped=[])

    async def compress_archived(self, key: str, cutoff: str) -> bool:
        """Try one physical storage unit without queuing behind foreground work."""
        return await self._try_archive_operation(lambda: self._store.compress_archived(key, cutoff), skipped=False)

    async def archives_imported(self) -> bool:
        if not self._archives_imported and await self._execute(
            None, self._store.archives_imported, operation_name="archives_imported",
            write=False, barrier=False,
        ):
            self._archives_imported = True
        return self._archives_imported

    async def archived_keys(self) -> list[str]:
        return await self._execute(
            None, self._store.archived_keys, operation_name="archived_keys",
            write=False, barrier=False,
        )

    async def import_conversations(
        self, source: SqliteSessionStore, keys: Mapping[str, str], *,
        history_projection: Callable[[Session], list[HistoryFact]],
    ) -> int:
        """Copy a staged snapshot into fresh generations, never replacing a live session."""
        def copy() -> int:
            archived = set(source.archived_keys())
            added = 0
            for old, new in keys.items():
                if self._store.read_version(new) is not None or self.peek_identity(new) is not None:
                    continue
                session = source.load(old)
                if session is None:
                    raise ValueError("Missing source conversation")
                current = self._store.read_version(old)
                if current and current[0] == session.generation:
                    continue
                # Do not inherit permissions, provider state, handles, or in-flight work.
                title = session.metadata.get("title")
                metadata: dict[str, Any] = {"title": title} if isinstance(title, str) else {}
                if summary := session_summary_from_metadata(session.metadata, fallback_last_active=session.updated_at):
                    metadata["_last_summary"] = summary
                target = Session(
                    key=new, messages=session.messages, created_at=session.created_at, updated_at=session.updated_at,
                    metadata=metadata, last_consolidated=session.last_consolidated,
                )
                self._store.save(target)
                facts = source.project_history(old, HistoryReader.all_facts) or history_projection(target)
                if facts:
                    self._store.append_history(new, facts, expected_generation=target.generation)
                if old in archived:
                    self._store.set_archived([new], True)
                added += 1
            return added

        return await self._execute(
            None, lambda: source.run_read(lambda: self._store.run_write(copy)), operation_name="import_conversations",
        )

    async def import_archives(self, keys: Sequence[str]) -> list[str]:
        values = list(keys)
        imported = await self._execute(
            None, lambda: self._store.import_archives(values), operation_name="import_archives",
        )
        self._archives_imported = True
        return imported

    async def set_archived(self, keys: Sequence[str], archived: bool) -> None:
        values = list(keys)
        if values:
            await self._execute(values, lambda: self._store.set_archived(values, archived), operation_name="set_archived")

    async def active_subagent_headers(self) -> list[tuple[str, dict[str, Any]]]:
        return await self._execute(
            None, self._store.active_subagent_headers,
            operation_name="active_subagent_headers", write=False,
        )

    async def recovery_candidates(self, key_prefix: str) -> list[tuple[str, bool]]:
        """Take one ordered read snapshot before startup admits new work."""
        return await self._execute(
            None, lambda: self._store.recovery_candidates(key_prefix),
            operation_name="recovery_candidates", write=False,
        )

    async def list_session_activity(self) -> list[tuple[str, str]]:
        """Discover idle candidates from committed activity; compaction rechecks the session."""
        return await self._execute(
            None, self._store.list_session_activity, operation_name="list_session_activity",
            write=False, barrier=False,
        )

    async def list_sessions(self) -> list[dict[str, Any]]:
        return await self._execute(
            None,
            lambda: cast(list[dict[str, Any]], self._store.list_sessions()),
            operation_name="list_sessions",
            write=False,
        )

    async def list_metadata(self) -> list[dict[str, Any]]:
        return await self.query_metadata(lambda rows: rows)

    async def query_metadata(
        self,
        project: Callable[[list[dict[str, Any]]], _T],
        *,
        archived: bool | None = None,
        keys: Sequence[str] | None = None,
        key_patterns: Sequence[str] | None = None,
    ) -> _T:
        """Read one committed display snapshot without waiting for active turns.

        Admission and shutdown still belong to this owner. Unlike an ordered
        mutation or session read, a sidebar snapshot may precede pending writes.
        Project detached rows on the reader after its SQL transaction closes.
        """
        context = copy_context()

        def read() -> _T:
            rows = (
                self._store.list_metadata(archived=archived, keys=keys)
                if key_patterns is None
                else self._store.list_webui_metadata(
                    archived=archived, keys=keys, key_patterns=key_patterns,
                )
            )
            return context.run(project, rows)

        return await self._execute(None, read, operation_name="query_metadata", write=False, barrier=False)

    async def project_webui_histories(
        self,
        keys: Sequence[str],
        project: Callable[[Iterator[HistoryReader]], _T],
        *,
        key_patterns: Sequence[str],
        listed: Callable[[dict[str, Any]], bool],
        cancelled: threading.Event,
    ) -> _T:
        """Authorize and project selected catalog entries from the same committed snapshot."""
        def read() -> _T:
            rows = self._store.list_webui_metadata(keys=keys, key_patterns=key_patterns)
            allowed = {row['key'] for row in rows if listed(row['metadata'])}
            with self._store.transaction(write=False) as db:
                return project(HistoryReader(db, key, self._store.path) for key in keys if key in allowed)

        return await self._execute(None, lambda: self._store.run_read(read, cancelled=cancelled),
                                   operation_name="project_webui_histories", write=False, barrier=False)

    async def webui_history_keys(self, key_prefix: str) -> list[str]:
        return await self._execute(
            None, lambda: [key for key, metadata in self._store.list_webui_key_types(key_prefix)
                           if self._types.public_history(metadata)],
            operation_name="webui_history_keys", write=False, barrier=False,
        )

    async def query_webui_catalog(
        self,
        project: Callable[[list[dict[str, Any]], list[dict[str, Any]]], _T],
        *,
        key_patterns: Sequence[str],
        archived: bool | None = None,
    ) -> _T:
        """Validate global handles and display rows from the same committed snapshot."""
        context = copy_context()

        def read() -> _T:
            with self._store.transaction(write=False):
                rows = self._store.list_webui_metadata(archived=archived, key_patterns=key_patterns)
                headers = self._store.list_handle_metadata() if rows else []
            return context.run(project, rows, headers)

        return await self._execute(None, read, operation_name="query_webui_catalog", write=False, barrier=False)

    async def rename_model_preset(self, old_name: str, new_name: str) -> int:
        """Rename persisted preset references in one owner-serialized transaction."""
        if old_name == new_name:
            return 0

        def rename() -> int:
            changed = self._store.rename_model_preset(old_name, new_name)
            with self._cache_lock:
                for key in changed:
                    self._snapshots.pop(key, None)
            return len(changed)

        return await self._execute(None, rename, operation_name="rename_model_preset")

    async def ensure_session_handles(self) -> dict[str, str]:
        """Allocate stable public handles through the runtime mutation owner."""
        from nanobot.session.session_handles import (
            SESSION_HANDLE_METADATA_KEY,
            allocate_session_handles,
        )

        def read() -> tuple[dict[str, str], dict[str, str]]:
            return self._store.run_read(
                lambda: allocate_session_handles(self._store.list_handle_metadata(), self._types),
            )

        def allocate() -> dict[str, str]:
            changed: list[str] = []

            def write() -> dict[str, str]:
                names, updates = allocate_session_handles(self._store.list_handle_metadata(), self._types)
                for key, name in updates.items():
                    if self._store.update_metadata(
                        key,
                        {SESSION_HANDLE_METADATA_KEY: name},
                    ):
                        changed.append(key)
                return names

            names = self._store.run_write(write)
            with self._cache_lock:
                for key in changed:
                    self._snapshots.pop(key, None)
            return names

        async def ensure() -> dict[str, str]:
            names, updates = await self._run_operation(read, write=False)
            if updates:
                # Another process may allocate or delete after our read snapshot.
                # Recompute the full allocation under the cross-process write lock.
                names = await self._run_operation(allocate, write=True)
            return names

        return await self._submit(None, ensure, operation_name="ensure_session_handles")

    async def prune_dream_sessions(self, *, keep: int = 10) -> int:
        """Delete older Dream conversations in one transaction on the owner worker."""
        def prune() -> list[str]:
            def write() -> list[str]:
                rows = [row for row in self._store.list_sessions() if is_dream_session(row["key"])]
                removed = [row["key"] for row in rows[max(0, keep):]]
                for key in removed:
                    self._store.delete(key)
                return removed

            removed = self._store.run_write(write)
            with self._cache_lock:
                for key in removed:
                    self._transients.pop(key, None)
                    self._snapshots.pop(key, None)
                    self._policies.pop(key, None)
                    self._retired.add(key)
            return removed

        removed = await self._execute(None, prune, operation_name="prune_dream_sessions")
        if self._on_delete is not None:
            for key in removed:
                self._on_delete(key)
        return len(removed)

    def forget_transient(self, key: str) -> None:
        """Drop process-local cache state; runtime disposal should use discard()."""
        with self._cache_lock:
            self._transients.pop(key, None)
            self._snapshots.pop(key, None)

    async def discard(self, key: str) -> None:
        def discard() -> None:
            with self._cache_lock:
                self._transients.pop(key, None)
                self._snapshots.pop(key, None)
                self._policies.pop(key, None)
                self._retired.add(key)
        await self._execute(key, discard, operation_name="discard")

    async def fork(
        self, source_key: str, target_key: str, before_user_index: int,
        *, title: str | None = None,
        history_projection: Callable[[Session], list[HistoryFact]] | None = None,
    ) -> Session | None:
        if source_key == target_key:
            raise ValueError("new fork requires a different target session")

        def commit() -> Session | None:
            def write() -> Session | None:
                source = self._load(source_key)
                if source is None:
                    return None
                target = fork_session(
                    source, target_key, before_user_index, exclude_metadata=frozenset(self._generation_exclusions),
                )
                if target is None:
                    return None
                if title:
                    target.metadata["title"] = title
                self._commit(target)
                copied = self._store.copy_history_prefix(source_key, target, before_user_index)
                if not copied and history_projection is not None:
                    facts = history_projection(target)
                    facts.append(HistoryFact(HistoryKind.FORK_BOUNDARY, created_at_ms=int(target.created_at.timestamp() * 1000)))
                    self._store.append_history(target.key, facts, expected_generation=target.generation)
                return target

            target = self._store.run_write(write)
            if target is None:
                return None
            self._publish(target)
            return self._draft(target)
        return await self._execute(
            (source_key, target_key),
            commit,
            operation_name="fork",
        )

    async def replace_input(
        self, key: str, source_id: str, message: InboundMessage, locate: InputLocator | None,
    ) -> Session | None:
        """Replace an anchored input, or return None for an exact retry. A busy lane may only retry."""
        from nanobot.session.recovery import PENDING_FOLLOWUP_ID_KEY, record_pending_followup

        receipt = {"turn_id": message.metadata[INBOUND_META_TURN_ID], "source_id": source_id, "text": message.content}

        def write() -> tuple[Session, str] | None:
            session = self._load(key, history=locate is not None)
            if session is None or not session.policy.persist:
                raise EditError("edit_source_changed")
            previous = session.metadata.get(EDIT_RECEIPT_KEY)
            if isinstance(previous, dict) and cast(dict[str, object], previous).get("turn_id") == receipt["turn_id"]:
                if previous != receipt:
                    raise EditError("edit_request_conflict")
                return None
            resolve = locate
            if resolve is None or any(session.metadata.get(name) for name in _RESERVED_KEYS):
                raise EditError("edit_session_busy")
            boundary, ordinal, entry, new_input = self._store.project_history(key, lambda history: resolve(session, history))
            if not 0 <= boundary < len(session.messages):
                raise EditError("edit_source_changed")
            if session.provider_state is not None:
                from nanobot.providers.openai_responses.state import responses_state_before_input

                session.provider_state = (
                    responses_state_before_input(session.provider_state, session.messages, boundary)
                    if not session.last_archived else None
                )
            del session.messages[boundary:]
            if session.last_archived > boundary:
                session.last_archived = 0
                session.metadata.pop("_last_summary", None)
            for name in GENERATION_HISTORY_KEYS | self._generation_exclusions | {"request_origin"}:
                session.metadata.pop(name, None)
            followup_id = record_pending_followup(session, message)
            if followup_id is None:
                raise ValueError("replacement input cannot be journaled")
            session.metadata[EDIT_RECEIPT_KEY] = receipt
            self._store.replace_input_suffix(session, ordinal, entry, new_input)
            return session, followup_id

        def commit() -> Session | None:
            result = self._store.run_write(write)
            if result is None:
                return None
            session, followup_id = result
            message.metadata[PENDING_FOLLOWUP_ID_KEY] = followup_id
            self._publish(session)
            return self._draft(session)

        return await self._execute(key, commit, operation_name="replace_input")

    async def delete(
        self,
        key: str,
        *,
        expected_generation: str | None = None,
    ) -> bool:
        def delete() -> tuple[bool, set[str]]:
            def write() -> tuple[bool, set[str]]:
                session = self._load(key, history=False)
                if expected_generation is not None and (
                    session is None or session.generation != expected_generation
                ):
                    raise SessionConflictError("delete belongs to a replaced session")
                transient_children: dict[str, list[str]] = {}
                with self._cache_lock:
                    for child in self._transients.values():
                        parent = child.metadata.get(PARENT_SESSION_KEY)
                        if isinstance(parent, str):
                            transient_children.setdefault(parent, []).append(child.key)
                pending = [key]
                removed: set[str] = set()
                deleted = False
                while pending:
                    current = pending.pop()
                    if current in removed:
                        continue
                    removed.add(current)
                    for child_key in self._store.child_session_keys(current):
                        child_meta = self._store.read_metadata(child_key)
                        if child_meta is None or not self._types.public_history(child_meta["metadata"]):
                            pending.append(child_key)
                    pending.extend(transient_children.get(current, ()))
                    deleted = self._store.delete(current) or deleted
                return deleted, removed

            deleted, removed = self._store.run_write(write)
            with self._cache_lock:
                for current in removed:
                    self._transients.pop(current, None)
                    self._snapshots.pop(current, None)
                    self._policies.pop(current, None)
                    self._retired.add(current)
            return deleted, removed

        deleted, removed = await self._execute(None, delete, operation_name="delete")
        if self._on_delete is not None:
            for current in removed:
                self._on_delete(current)
        return deleted

    async def update_metadata(
        self,
        key: str,
        updates: Mapping[str, Any],
        *,
        remove: Sequence[str] = (),
        expected_generation: str | None = None,
        create_if_missing: bool = False,
    ) -> None:
        """Commit metadata changes without granting access to the live transcript."""
        values = deepcopy(dict(updates))
        removed = tuple(remove)
        if _RESERVED_KEYS.intersection(values) or _RESERVED_KEYS.intersection(removed):
            raise ValueError("turn state must be changed through turn operations")

        def change(metadata: dict[str, Any]) -> None:
            for name in removed:
                metadata.pop(name, None)
            metadata.update(values)

        await self.mutate_metadata(
            key,
            change,
            expected_generation=expected_generation,
            create_if_missing=create_if_missing,
        )

    async def import_messages(
        self,
        key: str,
        messages: Sequence[Mapping[str, Any]],
        *,
        metadata: Mapping[str, Any] | None = None,
        require_empty: bool = False,
    ) -> Session:
        """Validate and commit an import as one operation, or leave state unchanged."""
        records = deepcopy([dict(message) for message in messages])
        values = deepcopy(dict(metadata or {}))
        if _RESERVED_KEYS.intersection(values):
            raise ValueError("cannot import active turn state as metadata")
        for record in records:
            if record.get("role") not in {"user", "assistant", "tool", "system"}:
                raise ValueError("unsupported message role")
            if "content" not in record:
                raise ValueError("messages must include content")

        def change(session: Session) -> Session:
            if session.metadata.get(_PENDING_KEY):
                raise SessionConflictError("cannot import into an active or interrupted session")
            if require_empty and session.messages:
                raise SessionConflictError("restore target is not empty")
            if records:
                session.messages.extend(records)
                session.invalidate_model_context()
            session.metadata.update(values)
            session.updated_at = datetime.now()
            return session

        return await self._execute(
            key,
            lambda: self._change(key, change, create_if_missing=True),
            operation_name="import_messages",
        )

    async def reset(self, key: str) -> None:
        """Clear the transcript and revoke any old turn in one commit."""
        def reset() -> None:
            def write() -> Session:
                old = self._load(key, history=False)
                with self._cache_lock:
                    self._retired.discard(key)
                session = Session(key=key)
                if old is not None:
                    session.policy = old.policy
                    session.metadata = deepcopy(old.metadata)
                for name in GENERATION_HISTORY_KEYS | self._generation_exclusions | {"_last_summary"}:
                    session.metadata.pop(name, None)
                if session.policy.persist:
                    self._store.delete(key, preserve_archive=True)
                self._commit(session)
                return session

            session = self._store.run_write(write)
            self._publish(session)
        await self._execute(key, reset)
