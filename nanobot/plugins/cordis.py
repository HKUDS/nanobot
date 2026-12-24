"""Cordis-inspired microkernel primitives for nanobot plugin runtime lifecycle.

Maps three Cordis concepts cleanly onto out-of-process WIT plugins:
- ``EffectScope``: tracks reversible side effects (tools, hooks, tasks) and disposes them LIFO.
- ``HostService``: typed capability unit implementing one versioned ``nanobot:host/*`` import.
- ``PluginContext``: central host service registry resolving ``imports.required`` / ``optional``
  against operator grants and SemVer compatibility before a ``PluginFiber`` activates.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable, Coroutine, Mapping
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, TypeVar

from loguru import logger

from nanobot.plugins.contract import (
    SemVer,
    effective_import_version,
    grant_allows,
    semver_satisfies,
)

if TYPE_CHECKING:
    from nanobot.agent.plugins import ResolvedAgentPluginRuntime
    from nanobot.bus.events import DirectActorProvenance

_T = TypeVar("_T")

Disposer = Callable[[], Awaitable[None] | None]
FiberState = Literal["pending", "starting", "active", "disposing", "disposed"]


@dataclass(frozen=True, slots=True)
class PluginIdentity:
    """Immutable host identity and correlation helpers passed to injected ``HostService``s."""

    name: str
    fingerprint: str
    opaque_id: Callable[..., str]
    direct_actor_key: Callable[[DirectActorProvenance], str]


@dataclass(frozen=True, slots=True)
class TurnEnvelope:
    """Host-owned turn attributes inspected by injected scope projection services."""

    workspace: Path | None
    sender_id: str | None
    direct_actor: DirectActorProvenance | None
    channel: str
    inbound_channel: str


HostRpcHandler = Callable[[PluginIdentity, dict[str, Any]], Awaitable[object]]
TurnScopeProjector = Callable[[PluginIdentity, TurnEnvelope, dict[str, Any]], None]
ViewScopeProjector = Callable[[PluginIdentity, Path | None, dict[str, Any]], None]


def _empty_rpc_handlers() -> Mapping[str, HostRpcHandler]:
    return {}


@dataclass(frozen=True, slots=True)
class HostService:
    """One host-provided importable interface (equivalent to a Cordis Service + WIT import)."""

    interface_id: str
    version: SemVer
    rpc_handlers: Mapping[str, HostRpcHandler] = field(default_factory=_empty_rpc_handlers)
    project_turn_scope: TurnScopeProjector | None = None
    project_view_scope: ViewScopeProjector | None = None

    @property
    def wire_key(self) -> str:
        return f"{self.interface_id}@{self.version.major}"

    def rpc_table(self) -> dict[str, HostRpcHandler]:
        return {
            f"{self.wire_key}#{func}": handler
            for func, handler in self.rpc_handlers.items()
        }


class EffectScope:
    """Reversible side-effect scope unwinding disposers and tasks in LIFO order."""

    def __init__(self, label: str) -> None:
        self.label = label
        self._disposers: list[tuple[int, Disposer]] = []
        self._tasks: set[asyncio.Task[Any]] = set()
        self._next_token = 0
        self._disposed = False

    @property
    def disposed(self) -> bool:
        return self._disposed

    def effect(self, disposer: Disposer) -> Callable[[], None]:
        """Register a reversible cleanup callback; returns an early-remove handle."""
        if self._disposed:
            result = disposer()
            if inspect.isawaitable(result):
                with suppress(RuntimeError):
                    asyncio.get_running_loop().create_task(self._run_awaitable(result))
            return lambda: None

        self._next_token += 1
        token = self._next_token
        self._disposers.append((token, disposer))

        def _remove() -> None:
            self._disposers = [(tid, fn) for tid, fn in self._disposers if tid != token]

        return _remove

    def spawn(self, coro: Coroutine[Any, Any, _T], *, name: str) -> asyncio.Task[_T]:
        """Spawn a task bound to this scope; cancelled automatically on ``dispose()``."""
        if self._disposed:
            coro.close()
            raise RuntimeError(f"EffectScope '{self.label}' is already disposed")
        task: asyncio.Task[_T] = asyncio.create_task(coro, name=name)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def _run_awaitable(self, awaitable: Awaitable[None]) -> None:
        with suppress(asyncio.CancelledError, Exception):
            await awaitable

    async def dispose(self) -> None:
        """Idempotently unwind all registered effects and tasks in reverse order."""
        if self._disposed:
            return
        self._disposed = True
        current = asyncio.current_task()

        disposers = list(reversed(self._disposers))
        self._disposers.clear()
        for _token, disposer in disposers:
            try:
                outcome = disposer()
                if inspect.isawaitable(outcome):
                    await outcome
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                logger.warning("EffectScope '{}' disposer failed ({})", self.label, type(exc).__name__)

        pending_tasks = [task for task in list(self._tasks) if task is not current]
        self._tasks.clear()
        for task in pending_tasks:
            if not task.done():
                task.cancel()
        if pending_tasks:
            await asyncio.gather(*pending_tasks, return_exceptions=True)


class PluginContext:
    """Host service container resolving Cordis-style required/optional WIT imports."""

    def __init__(self) -> None:
        self._services: dict[tuple[str, int], HostService] = {}

    def provide(self, service: HostService) -> Callable[[], None]:
        key = (service.interface_id, service.version.major)
        self._services[key] = service

        def _revoke() -> None:
            if self._services.get(key) is service:
                self._services.pop(key, None)

        return _revoke

    def resolve_imports(
        self,
        spec: ResolvedAgentPluginRuntime,
    ) -> dict[str, tuple[HostService, SemVer]] | None:
        """Resolve all declared required and optional imports against registered HostServices."""
        injected: dict[str, tuple[HostService, SemVer]] = {}

        for req in spec.required_imports:
            resolved = self._match_import(req.id, req.version, spec.granted_imports)
            if resolved is None:
                return None
            svc, version = resolved
            injected[svc.wire_key] = (svc, version)

        for opt in spec.optional_imports:
            resolved = self._match_import(opt.id, opt.version, spec.granted_imports)
            if resolved is not None:
                svc, version = resolved
                injected[svc.wire_key] = (svc, version)

        return injected

    def _match_import(
        self,
        iface_id: str,
        requested: SemVer,
        granted: tuple[Any, ...],
    ) -> tuple[HostService, SemVer] | None:
        service = self._services.get((iface_id, requested.major))
        if service is None or not semver_satisfies(service.version, requested):
            return None
        for grant in granted:
            if not grant_allows(grant, iface_id, requested):
                continue
            effective = effective_import_version(service.version, grant)
            if semver_satisfies(effective, requested):
                return service, effective
        return None
