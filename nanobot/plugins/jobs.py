"""Host-owned durable background job proposals and single-use human approval for Agent Plugins.

Mounted onto ``PluginContext`` as the ``nanobot:host/jobs@1.0.0`` ``HostService``.
SQLite WAL storage under ``<config-dir>/plugin-jobs/`` is created lazily on first proposal.
Approved jobs run once through ``SubagentService`` under ``BACKGROUND_READONLY_ALLOWED_TOOLS``
and restricted workspace clamping; interrupted runs never auto-replay on restart.
"""

from __future__ import annotations

import asyncio
import json
import re
import secrets
import sqlite3
import time
from collections.abc import Callable, Generator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal, TypeVar

from loguru import logger
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    ValidationError,
    field_validator,
)

from nanobot.agent.plugins import (
    agent_plugin_package_fingerprint,
    discover_agent_plugins,
    resolve_authorized_runtime_interfaces,
)
from nanobot.agent.subagent import SubagentControlError, SubagentService
from nanobot.config.loader import load_config
from nanobot.plugins.contract import IMPORT_JOBS, V1, grant_allows
from nanobot.plugins.cordis import HostService, PluginIdentity
from nanobot.plugins.runtime import HostRpcCallError
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScopeError,
    build_workspace_scope,
    validate_workspace_scope_payload,
)
from nanobot.session.keys import is_internal_session
from nanobot.session.manager import SessionManager, SessionPolicy

_T = TypeVar("_T")

PluginJobStatus = Literal[
    "pending_approval",
    "scheduled",
    "dispatching",
    "running",
    "completed",
    "denied",
    "cancelled",
    "expired",
    "revoked",
    "failed",
    "interrupted",
]

_TERMINAL_STATUSES: frozenset[str] = frozenset({
    "completed",
    "denied",
    "cancelled",
    "expired",
    "revoked",
    "failed",
    "interrupted",
})

_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,96}$")
_JOB_ID_RE = re.compile(r"^job_[0-9a-f]{24}$")
_MAX_TITLE_CHARS = 120
_MAX_INSTRUCTIONS_CHARS = 4_000
_MAX_DELAY_SECONDS = 86_400
_MIN_TTL_SECONDS = 60
_MAX_TTL_SECONDS = 86_400
_DEFAULT_TTL_SECONDS = 3_600
_MAX_PENDING_PER_PLUGIN = 16
_MAX_ACTIVE_PER_PLUGIN = 8
_MAX_HISTORY_RECORDS = 200
_MAX_RESULT_CHARS = 8_000
_MAX_ERROR_CHARS = 240

BACKGROUND_READONLY_ALLOWED_TOOLS: frozenset[str] = frozenset({
    "read_file",
    "list_dir",
    "find_files",
    "grep",
})


class PluginJobError(RuntimeError):
    """Sanitized, secret-free error returned to plugin RPC or host WebUI callers."""

    def __init__(self, code: str, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True, slots=True)
class _PolicyCheck:
    ok: bool
    code: str | None = None
    reason: str | None = None
    display_name: str = ""


def _clean_printable(raw: str, *, max_chars: int, field_name: str, allow_newlines: bool) -> str:
    cleaned = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not cleaned:
        raise ValueError(f"{field_name} must not be empty.")
    if len(cleaned) > max_chars:
        raise ValueError(f"{field_name} exceeds {max_chars} characters.")
    for ch in cleaned:
        code = ord(ch)
        if code == 127 or (code < 32 and not (allow_newlines and ch in {"\n", "\t"})):
            raise ValueError(f"{field_name} contains unsupported control characters.")
    return cleaned


def _sanitize_error_text(raw: str | None, fallback: str) -> str:
    if not raw:
        return fallback
    cleaned = "".join(ch for ch in raw.replace("\r\n", " ").replace("\n", " ") if 32 <= ord(ch) != 127).strip()
    return cleaned[:_MAX_ERROR_CHARS] or fallback


class _JobProposalParams(BaseModel):
    """Strict security boundary for ``nanobot:host/jobs@1#propose`` payloads."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    idempotency_key: StrictStr = Field(alias="idempotencyKey")
    title: StrictStr
    instructions: StrictStr
    delay_seconds: StrictInt = Field(default=0, ge=0, le=_MAX_DELAY_SECONDS, alias="delaySeconds")
    ttl_seconds: StrictInt = Field(default=_DEFAULT_TTL_SECONDS, ge=_MIN_TTL_SECONDS, le=_MAX_TTL_SECONDS, alias="ttlSeconds")
    share_result: StrictBool = Field(default=True, alias="shareResult")
    requires_session: StrictBool = Field(default=False, alias="requiresSession")

    @field_validator("idempotency_key")
    @classmethod
    def _check_key(cls, value: str) -> str:
        if _IDEMPOTENCY_KEY_RE.fullmatch(value) is None:
            raise ValueError("idempotencyKey must be 1..96 safe identifier characters.")
        return value

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        return _clean_printable(value, max_chars=_MAX_TITLE_CHARS, field_name="title", allow_newlines=False)

    @field_validator("instructions")
    @classmethod
    def _check_instructions(cls, value: str) -> str:
        return _clean_printable(value, max_chars=_MAX_INSTRUCTIONS_CHARS, field_name="instructions", allow_newlines=True)


def _plugin_jobs_db_path(config_path: Path, workspace: Path) -> Path:
    ws_id = sha256(str(workspace.expanduser().resolve()).encode("utf-8")).hexdigest()[:12]
    return config_path.expanduser().resolve().parent / "plugin-jobs" / f"{ws_id}.sqlite3"


def _connect_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with suppress(OSError):
        db_path.parent.chmod(0o700)
    conn = sqlite3.connect(str(db_path), timeout=15.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS plugin_jobs (
            job_id TEXT PRIMARY KEY,
            plugin_name TEXT NOT NULL,
            display_name TEXT NOT NULL,
            package_fingerprint TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            title TEXT NOT NULL,
            instructions TEXT NOT NULL,
            delay_seconds INTEGER NOT NULL,
            share_result INTEGER NOT NULL,
            approved_share_result INTEGER,
            requires_session INTEGER NOT NULL,
            status TEXT NOT NULL,
            created_at REAL NOT NULL,
            expires_at REAL NOT NULL,
            decided_at REAL,
            run_at REAL,
            dispatch_started_at REAL,
            dispatch_attempt_id TEXT,
            completed_at REAL,
            target_session_key TEXT,
            target_session_generation TEXT,
            target_session_title TEXT,
            target_workspace_path TEXT,
            subagent_task_id TEXT,
            subagent_session_key TEXT,
            result_text TEXT,
            error_code TEXT,
            error_message TEXT,
            UNIQUE(plugin_name, idempotency_key)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_plugin_jobs_status_created ON plugin_jobs(status, created_at DESC)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_plugin_jobs_plugin_created ON plugin_jobs(plugin_name, created_at DESC)")
    with suppress(OSError):
        db_path.chmod(0o600)
    return conn


@contextmanager
def _immediate_tx(conn: sqlite3.Connection) -> Generator[sqlite3.Connection, None, None]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        if conn.in_transaction:
            conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


class PluginJobService:
    """Own durable plugin background-job proposals, human approval, and SubagentService dispatch."""

    def __init__(
        self,
        *,
        workspace: Path,
        sessions: SessionManager,
        subagents: SubagentService | None,
        config_path: Path,
        registered_tool_names: Callable[[], frozenset[str]],
        default_restrict_to_workspace: bool = True,
    ) -> None:
        self._workspace = workspace.expanduser().resolve()
        self._sessions = sessions
        self._subagents = subagents
        self._config_path = config_path.expanduser().resolve()
        self._registered_tool_names = registered_tool_names
        self._default_restrict_to_workspace = default_restrict_to_workspace
        self._db_path = _plugin_jobs_db_path(self._config_path, self._workspace)
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._closed = False
        self._started = False

    @property
    def db_path(self) -> Path:
        return self._db_path

    @property
    def workspace_label(self) -> str:
        return self._workspace.name or "workspace"

    def _effective_allowed_tools(self) -> frozenset[str]:
        return BACKGROUND_READONLY_ALLOWED_TOOLS & self._registered_tool_names()

    def _run_db(self, fn: Callable[[sqlite3.Connection], _T]) -> _T:
        conn = _connect_db(self._db_path)
        try:
            return fn(conn)
        finally:
            conn.close()

    def as_host_service(self) -> HostService:
        """Mount ``nanobot:host/jobs@1.0.0`` onto ``PluginContext``."""

        async def _wrap(coro: Any) -> object:
            try:
                return await coro
            except PluginJobError as exc:
                raise HostRpcCallError(-32010, exc.code, data={"code": exc.code, "message": exc.message}) from exc

        async def _rpc_propose(ident: PluginIdentity, params: dict[str, Any]) -> object:
            return await _wrap(self.propose(plugin_name=ident.name, plugin_fingerprint=ident.fingerprint, params=params))

        async def _rpc_get(ident: PluginIdentity, params: dict[str, Any]) -> object:
            job_id = params.get("jobId")
            if type(job_id) is not str:
                raise HostRpcCallError(-32602, "invalid_params")
            return await _wrap(self.get_for_plugin(plugin_name=ident.name, plugin_fingerprint=ident.fingerprint, job_id=job_id))

        async def _rpc_list(ident: PluginIdentity, params: dict[str, Any]) -> object:
            raw_limit = params.get("limit", 20)
            if type(raw_limit) is not int:
                raise HostRpcCallError(-32602, "invalid_params")
            return await _wrap(self.list_for_plugin(plugin_name=ident.name, plugin_fingerprint=ident.fingerprint, limit=raw_limit))

        async def _rpc_cancel(ident: PluginIdentity, params: dict[str, Any]) -> object:
            job_id = params.get("jobId")
            if type(job_id) is not str:
                raise HostRpcCallError(-32602, "invalid_params")
            return await _wrap(self.cancel(job_id=job_id, plugin_name=ident.name, plugin_fingerprint=ident.fingerprint))

        return HostService(
            interface_id=IMPORT_JOBS,
            version=V1,
            rpc_handlers={
                "propose": _rpc_propose,
                "get": _rpc_get,
                "list": _rpc_list,
                "cancel": _rpc_cancel,
            },
        )

    def _resolve_session_workspace(self, metadata: dict[str, Any]) -> Path:
        raw_scope = metadata.get(WORKSPACE_SCOPE_METADATA_KEY)
        if raw_scope is None:
            return self._workspace
        try:
            scope = validate_workspace_scope_payload(
                raw_scope,
                default_workspace=self._workspace,
                default_restrict_to_workspace=True,
            )
        except WorkspaceScopeError as exc:
            raise PluginJobError(
                "invalid_session_workspace",
                "Target conversation workspace is invalid or no longer exists.",
                status=400,
            ) from exc
        resolved_root = scope.project_path.expanduser().resolve()
        if self._default_restrict_to_workspace and not resolved_root.is_relative_to(self._workspace):
            raise PluginJobError(
                "workspace_scope_denied",
                "Target conversation workspace exceeds the restricted host workspace.",
                status=403,
            )
        return resolved_root

    def _verify_plugin_policy_sync(self, plugin_name: str, expected_fingerprint: str) -> _PolicyCheck:
        try:
            cfg = load_config(self._config_path)
        except Exception:
            return _PolicyCheck(False, "policy_unavailable", "Host configuration could not be read.")
        auth = cfg.plugins.runtime.get(plugin_name)
        if auth is None or not auth.enabled:
            return _PolicyCheck(False, "runtime_revoked", "Plugin runtime authorization is disabled.")
        approved_fp = auth.fingerprint.strip().lower()
        if approved_fp != expected_fingerprint.strip().lower():
            return _PolicyCheck(False, "fingerprint_mismatch", "Plugin authorization fingerprint changed.")
        plugin = next((p for p in discover_agent_plugins(self._workspace) if p.name == plugin_name), None)
        if plugin is None or plugin.runtime is None or not plugin.runtime.declares_import(IMPORT_JOBS, 1):
            return _PolicyCheck(
                False,
                "plugin_unavailable",
                "Plugin package is missing or no longer imports nanobot:host/jobs@1.",
            )
        resolved = resolve_authorized_runtime_interfaces(plugin.runtime, auth)
        if resolved is None or not any(grant_allows(g, IMPORT_JOBS, V1) for g in resolved[1]):
            return _PolicyCheck(
                False,
                "capability_revoked",
                "Plugin runtime is not authorized for nanobot:host/jobs@1.",
            )
        actual_fp = agent_plugin_package_fingerprint(plugin.root)
        if actual_fp is None or actual_fp != approved_fp:
            return _PolicyCheck(False, "package_modified", "Plugin package files changed since authorization.")
        return _PolicyCheck(True, display_name=plugin.display_name)

    async def _validate_ordinary_session(
        self,
        session_key: str,
        *,
        expected_generation: str | None = None,
        expected_workspace: str | None = None,
    ) -> tuple[str, str, str, Path]:
        cleaned = session_key.strip()
        if not cleaned or is_internal_session(cleaned):
            raise PluginJobError("invalid_session", "Selected conversation is not an ordinary session.", status=400)
        header = await self._sessions.state.read_header(cleaned)
        if header is None:
            raise PluginJobError("invalid_session", "Selected conversation no longer exists.", status=404)
        if not header.policy.persist or not self._sessions.types.public_history(header.metadata):
            raise PluginJobError("invalid_session", "Selected conversation is private, temporary, or non-ordinary.", status=400)
        if expected_generation is not None and header.generation != expected_generation:
            raise PluginJobError("session_changed", "Target conversation generation changed before dispatch.", status=409)
        effective_ws = self._resolve_session_workspace(header.metadata)
        if expected_workspace is not None and str(effective_ws) != expected_workspace:
            raise PluginJobError("session_workspace_changed", "Target conversation workspace changed before dispatch.", status=409)
        raw_title = header.metadata.get("title")
        title = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else cleaned
        return cleaned, header.generation, title[:120], effective_ws

    async def _list_ordinary_sessions(self) -> list[dict[str, str]]:
        rows = await asyncio.to_thread(self._sessions.list_sessions)
        out: list[dict[str, str]] = []
        for row in rows:
            key = row.get("key")
            if not isinstance(key, str) or not key or is_internal_session(key):
                continue
            header = await self._sessions.state.read_header(key)
            if header is None or not header.policy.persist or not self._sessions.types.public_history(header.metadata):
                continue
            try:
                resolved_ws = self._resolve_session_workspace(header.metadata)
            except PluginJobError:
                continue
            raw_title = header.metadata.get("title")
            title = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else str(row.get("title") or key)
            out.append({"key": key, "title": title[:120], "workspace_label": resolved_ws.name or "workspace"})
            if len(out) >= 50:
                break
        return out

    def _prune_history(self, conn: sqlite3.Connection) -> None:
        overflow = int(conn.execute("SELECT COUNT(*) FROM plugin_jobs").fetchone()[0]) - _MAX_HISTORY_RECORDS
        if overflow <= 0:
            return
        placeholders = ",".join("?" for _ in _TERMINAL_STATUSES)
        conn.execute(
            f"""
            DELETE FROM plugin_jobs WHERE job_id IN (
                SELECT job_id FROM plugin_jobs WHERE status IN ({placeholders})
                ORDER BY COALESCE(completed_at, decided_at, created_at) ASC LIMIT ?
            )
            """,
            (*sorted(_TERMINAL_STATUSES), overflow),
        )

    def _expire_stale_pending(self, conn: sqlite3.Connection, now: float) -> None:
        conn.execute(
            """
            UPDATE plugin_jobs
            SET status = 'expired', completed_at = ?,
                error_code = 'approval_expired', error_message = 'Approval request expired before decision.'
            WHERE status = 'pending_approval' AND expires_at <= ?
            """,
            (now, now),
        )

    def _project_for_plugin(self, row: sqlite3.Row, *, policy_ok: bool, deduplicated: bool = False) -> dict[str, Any]:
        status = str(row["status"])
        share_allowed = bool(row["share_result"]) and bool(row["approved_share_result"])
        disclosed = (
            str(row["result_text"])
            if status == "completed" and share_allowed and policy_ok and row["result_text"] is not None
            else None
        )
        payload: dict[str, Any] = {
            "jobId": str(row["job_id"]),
            "status": status,
            "title": str(row["title"]),
            "delaySeconds": int(row["delay_seconds"]),
            "shareResult": bool(row["share_result"]),
            "approvedShareResult": None if row["approved_share_result"] is None else bool(row["approved_share_result"]),
            "requiresSession": bool(row["requires_session"]),
            "createdAt": float(row["created_at"]),
            "expiresAt": float(row["expires_at"]),
            "decidedAt": float(row["decided_at"]) if row["decided_at"] is not None else None,
            "runAt": float(row["run_at"]) if row["run_at"] is not None else None,
            "completedAt": float(row["completed_at"]) if row["completed_at"] is not None else None,
            "result": disclosed,
            "errorCode": str(row["error_code"]) if row["error_code"] else None,
            "error": str(row["error_message"]) if row["error_message"] else None,
        }
        if deduplicated:
            payload["deduplicated"] = True
        return payload

    def _project_for_host(self, row: sqlite3.Row, policy: _PolicyCheck) -> dict[str, Any]:
        target_ws = str(row["target_workspace_path"]) if row["target_workspace_path"] else None
        return {
            "job_id": str(row["job_id"]),
            "plugin": str(row["plugin_name"]),
            "display_name": policy.display_name or str(row["display_name"]),
            "package_fingerprint": str(row["package_fingerprint"]),
            "title": str(row["title"]),
            "instructions": str(row["instructions"]),
            "status": str(row["status"]),
            "delay_seconds": int(row["delay_seconds"]),
            "share_result": bool(row["share_result"]),
            "approved_share_result": None if row["approved_share_result"] is None else bool(row["approved_share_result"]),
            "requires_session": bool(row["requires_session"]),
            "created_at": float(row["created_at"]),
            "expires_at": float(row["expires_at"]),
            "decided_at": float(row["decided_at"]) if row["decided_at"] is not None else None,
            "run_at": float(row["run_at"]) if row["run_at"] is not None else None,
            "completed_at": float(row["completed_at"]) if row["completed_at"] is not None else None,
            "workspace_label": (Path(target_ws).name or "workspace") if target_ws else self.workspace_label,
            "allowed_tools": sorted(self._effective_allowed_tools()),
            "target_session_key": str(row["target_session_key"]) if row["target_session_key"] else None,
            "target_session_title": str(row["target_session_title"]) if row["target_session_title"] else None,
            "result": str(row["result_text"]) if row["result_text"] is not None else None,
            "error_code": str(row["error_code"]) if row["error_code"] else None,
            "error": str(row["error_message"]) if row["error_message"] else None,
            "policy_valid": policy.ok,
            "policy_reason": None if policy.ok else policy.reason,
        }

    async def start(self) -> None:
        if self._started or self._closed:
            return
        self._started = True
        if not self._db_path.is_file():
            return
        for job_id, run_at in await asyncio.to_thread(self._recover_sync):
            self._schedule_dispatch_task(job_id, run_at)

    def _recover_sync(self) -> list[tuple[str, float]]:
        now = time.time()
        rearm: list[tuple[str, float]] = []

        def _tx(conn: sqlite3.Connection) -> None:
            with _immediate_tx(conn):
                self._expire_stale_pending(conn, now)
                conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = 'interrupted', completed_at = ?,
                        error_code = 'interrupted_restart',
                        error_message = 'Job was interrupted by gateway restart and was not replayed.'
                    WHERE status IN ('dispatching', 'running')
                    """,
                    (now,),
                )
                for row in conn.execute(
                    "SELECT job_id, plugin_name, package_fingerprint, run_at FROM plugin_jobs WHERE status = 'scheduled'"
                ).fetchall():
                    policy = self._verify_plugin_policy_sync(str(row["plugin_name"]), str(row["package_fingerprint"]))
                    if not policy.ok:
                        conn.execute(
                            """
                            UPDATE plugin_jobs
                            SET status = 'revoked', completed_at = ?, error_code = ?, error_message = ?
                            WHERE job_id = ? AND status = 'scheduled'
                            """,
                            (now, policy.code or "policy_revoked", policy.reason or "Policy revoked.", str(row["job_id"])),
                        )
                    else:
                        rearm.append((str(row["job_id"]), float(row["run_at"] or now)))

        self._run_db(_tx)
        return rearm

    async def propose(
        self,
        *,
        plugin_name: str,
        plugin_fingerprint: str,
        params: dict[str, Any],
    ) -> dict[str, Any]:
        if self._closed:
            raise PluginJobError("service_closed", "Background job service is stopping.", status=503)
        try:
            req = _JobProposalParams.model_validate(params)
        except ValidationError as exc:
            first_msg = exc.errors()[0]["msg"] if exc.errors() else "Invalid job proposal parameters."
            raise PluginJobError("invalid_params", str(first_msg), status=400) from exc

        payload_hash = sha256(
            json.dumps(
                {
                    "title": req.title,
                    "instructions": req.instructions,
                    "delaySeconds": req.delay_seconds,
                    "shareResult": req.share_result,
                    "requiresSession": req.requires_session,
                },
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        ).hexdigest()

        def _apply() -> dict[str, Any]:
            policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
            if not policy.ok:
                raise PluginJobError(
                    policy.code or "not_authorized",
                    policy.reason or "Plugin is not authorized to propose background jobs.",
                    status=403,
                )
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    existing = conn.execute(
                        "SELECT * FROM plugin_jobs WHERE plugin_name = ? AND idempotency_key = ?",
                        (plugin_name, req.idempotency_key),
                    ).fetchone()
                    if existing is not None:
                        if str(existing["payload_hash"]) != payload_hash:
                            raise PluginJobError(
                                "idempotency_conflict",
                                "idempotencyKey was already used with different job parameters.",
                                status=409,
                            )
                        return self._project_for_plugin(existing, policy_ok=True, deduplicated=True)

                    pending = int(
                        conn.execute(
                            "SELECT COUNT(*) FROM plugin_jobs WHERE plugin_name = ? AND status = 'pending_approval'",
                            (plugin_name,),
                        ).fetchone()[0]
                    )
                    if pending >= _MAX_PENDING_PER_PLUGIN:
                        raise PluginJobError("quota_exceeded", "Too many pending background job proposals for this plugin.", status=429)
                    active = int(
                        conn.execute(
                            "SELECT COUNT(*) FROM plugin_jobs WHERE plugin_name = ? AND status IN ('scheduled','dispatching','running')",
                            (plugin_name,),
                        ).fetchone()[0]
                    )
                    if active >= _MAX_ACTIVE_PER_PLUGIN:
                        raise PluginJobError("quota_exceeded", "Too many active background jobs for this plugin.", status=429)

                    job_id = f"job_{secrets.token_hex(12)}"
                    conn.execute(
                        """
                        INSERT INTO plugin_jobs (
                            job_id, plugin_name, display_name, package_fingerprint,
                            idempotency_key, payload_hash, title, instructions,
                            delay_seconds, share_result, approved_share_result,
                            requires_session, status, created_at, expires_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending_approval', ?, ?)
                        """,
                        (
                            job_id,
                            plugin_name,
                            policy.display_name or plugin_name,
                            plugin_fingerprint.strip().lower(),
                            req.idempotency_key,
                            payload_hash,
                            req.title,
                            req.instructions,
                            req.delay_seconds,
                            1 if req.share_result else 0,
                            1 if req.requires_session else 0,
                            now,
                            now + float(req.ttl_seconds),
                        ),
                    )
                    self._prune_history(conn)
                    row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    assert row is not None
                    return self._project_for_plugin(row, policy_ok=True, deduplicated=False)

            return self._run_db(_tx)

        return await asyncio.to_thread(_apply)

    async def get_for_plugin(self, *, plugin_name: str, plugin_fingerprint: str, job_id: str) -> dict[str, Any]:
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)
        if not self._db_path.is_file():
            raise PluginJobError("not_found", "Job not found.", status=404)

        def _query() -> dict[str, Any]:
            policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    row = conn.execute(
                        "SELECT * FROM plugin_jobs WHERE job_id = ? AND plugin_name = ?",
                        (job_id, plugin_name),
                    ).fetchone()
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    return self._project_for_plugin(row, policy_ok=policy.ok)

            return self._run_db(_tx)

        return await asyncio.to_thread(_query)

    async def list_for_plugin(self, *, plugin_name: str, plugin_fingerprint: str, limit: int = 20) -> dict[str, Any]:
        if type(limit) is not int or not (1 <= limit <= 50):
            raise PluginJobError("invalid_params", "limit must be an integer between 1 and 50.", status=400)
        if not self._db_path.is_file():
            return {"jobs": []}

        def _query() -> dict[str, Any]:
            policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    rows = conn.execute(
                        "SELECT * FROM plugin_jobs WHERE plugin_name = ? ORDER BY created_at DESC LIMIT ?",
                        (plugin_name, limit),
                    ).fetchall()
                    return {"jobs": [self._project_for_plugin(r, policy_ok=policy.ok) for r in rows]}

            return self._run_db(_tx)

        return await asyncio.to_thread(_query)

    async def list_for_host(self, *, limit: int = 60) -> dict[str, Any]:
        if not self._db_path.is_file():
            return {"jobs": [], "sessions": await self._list_ordinary_sessions()}

        def _query() -> list[dict[str, Any]]:
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> list[sqlite3.Row]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    return conn.execute(
                        "SELECT * FROM plugin_jobs ORDER BY created_at DESC LIMIT ?",
                        (min(max(limit, 1), _MAX_HISTORY_RECORDS),),
                    ).fetchall()

            rows = self._run_db(_tx)
            cache: dict[tuple[str, str], _PolicyCheck] = {}
            out: list[dict[str, Any]] = []
            for row in rows:
                key = (str(row["plugin_name"]), str(row["package_fingerprint"]))
                policy = cache.get(key)
                if policy is None:
                    policy = self._verify_plugin_policy_sync(*key)
                    cache[key] = policy
                out.append(self._project_for_host(row, policy))
            return out

        return {"jobs": await asyncio.to_thread(_query), "sessions": await self._list_ordinary_sessions()}

    async def approve(
        self,
        *,
        job_id: str,
        session_key: str | None = None,
        share_result: bool | None = None,
    ) -> dict[str, Any]:
        if self._closed:
            raise PluginJobError("service_closed", "Background job service is stopping.", status=503)
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)
        if share_result is not None and type(share_result) is not bool:
            raise PluginJobError("invalid_params", "shareResult must be a boolean.", status=400)

        existing = await asyncio.to_thread(self._fetch_job_sync, job_id)
        if existing is None:
            raise PluginJobError("not_found", "Job not found.", status=404)

        bound_key: str | None = None
        bound_gen: str | None = None
        bound_title: str | None = None
        bound_ws = str(self._workspace)
        if isinstance(session_key, str) and session_key.strip():
            bound_key, bound_gen, bound_title, resolved_ws = await self._validate_ordinary_session(session_key)
            bound_ws = str(resolved_ws)
        elif bool(existing["requires_session"]):
            raise PluginJobError(
                "session_required",
                "Select an authorized ordinary conversation before approving this task.",
                status=400,
            )

        def _commit() -> tuple[dict[str, Any], float]:
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> tuple[dict[str, Any], float]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    if str(row["status"]) != "pending_approval":
                        raise PluginJobError("already_decided", f"Job can no longer be approved (current status: {row['status']}).", status=409)
                    policy = self._verify_plugin_policy_sync(str(row["plugin_name"]), str(row["package_fingerprint"]))
                    if not policy.ok:
                        conn.execute(
                            """
                            UPDATE plugin_jobs
                            SET status = 'revoked', decided_at = ?, completed_at = ?, error_code = ?, error_message = ?
                            WHERE job_id = ? AND status = 'pending_approval'
                            """,
                            (now, now, policy.code or "policy_revoked", policy.reason or "Policy revoked.", job_id),
                        )
                        conn.execute("COMMIT")
                        raise PluginJobError(policy.code or "policy_revoked", policy.reason or "Plugin authorization or package changed.", status=403)

                    req_share = bool(row["share_result"])
                    approved_share = req_share if share_result is None else (req_share and share_result)
                    run_at = now + float(int(row["delay_seconds"]))
                    cur = conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'scheduled', decided_at = ?, run_at = ?, approved_share_result = ?,
                            target_session_key = ?, target_session_generation = ?,
                            target_session_title = ?, target_workspace_path = ?
                        WHERE job_id = ? AND status = 'pending_approval' AND expires_at > ?
                        """,
                        (now, run_at, 1 if approved_share else 0, bound_key, bound_gen, bound_title, bound_ws, job_id, now),
                    )
                    if cur.rowcount != 1:
                        raise PluginJobError("already_decided", "Job was already decided or expired.", status=409)
                    updated = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    assert updated is not None
                    return self._project_for_host(updated, policy), run_at

            return self._run_db(_tx)

        projected, run_at = await asyncio.to_thread(_commit)
        self._schedule_dispatch_task(job_id, run_at)
        return projected

    async def deny(self, *, job_id: str) -> dict[str, Any]:
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)
        if not self._db_path.is_file():
            raise PluginJobError("not_found", "Job not found.", status=404)

        def _commit() -> dict[str, Any]:
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    cur = conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'denied', decided_at = ?, completed_at = ?,
                            error_code = 'denied_by_user', error_message = 'Denied by host operator.'
                        WHERE job_id = ? AND status = 'pending_approval'
                        """,
                        (now, now, job_id),
                    )
                    row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    if cur.rowcount != 1:
                        raise PluginJobError("already_decided", f"Job can no longer be denied (current status: {row['status']}).", status=409)
                    policy = self._verify_plugin_policy_sync(str(row["plugin_name"]), str(row["package_fingerprint"]))
                    return self._project_for_host(row, policy)

            return self._run_db(_tx)

        return await asyncio.to_thread(_commit)

    async def cancel(
        self,
        *,
        job_id: str,
        plugin_name: str | None = None,
        plugin_fingerprint: str | None = None,
    ) -> dict[str, Any]:
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)

        def _mark_cancelled() -> tuple[sqlite3.Row, str | None, str | None, bool]:
            now = time.time()
            policy_ok = True
            if plugin_name is not None and plugin_fingerprint is not None:
                policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
                policy_ok = policy.ok
                if not policy.ok:
                    raise PluginJobError(policy.code or "not_authorized", policy.reason or "Plugin is not authorized.", status=403)
            if not self._db_path.is_file():
                raise PluginJobError("not_found", "Job not found.", status=404)

            def _tx(conn: sqlite3.Connection) -> tuple[sqlite3.Row, str | None, str | None, bool]:
                with _immediate_tx(conn):
                    self._expire_stale_pending(conn, now)
                    row = (
                        conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ? AND plugin_name = ?", (job_id, plugin_name)).fetchone()
                        if plugin_name is not None
                        else conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    )
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    if str(row["status"]) in _TERMINAL_STATUSES:
                        return row, None, None, policy_ok
                    sub_id = str(row["subagent_task_id"]) if row["subagent_task_id"] else None
                    owner = str(row["target_session_key"]) if row["target_session_key"] else f"plugin-job:{row['plugin_name']}"
                    conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'cancelled', completed_at = ?, error_code = 'cancelled', error_message = 'Job cancelled.'
                        WHERE job_id = ? AND status IN ('pending_approval', 'scheduled', 'dispatching', 'running')
                        """,
                        (now, job_id),
                    )
                    updated = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    assert updated is not None
                    return updated, sub_id, owner, policy_ok

            return self._run_db(_tx)

        row, sub_id, owner, policy_ok = await asyncio.to_thread(_mark_cancelled)
        task = self._tasks.pop(job_id, None)
        if task is not None and not task.done():
            task.cancel()
        if sub_id and owner and self._subagents is not None:
            with suppress(SubagentControlError, Exception):
                await self._subagents.cancel(sub_id, owner)
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)

        if plugin_name is not None:
            return self._project_for_plugin(row, policy_ok=policy_ok)
        policy = await asyncio.to_thread(self._verify_plugin_policy_sync, str(row["plugin_name"]), str(row["package_fingerprint"]))
        return self._project_for_host(row, policy)

    def _fetch_job_sync(self, job_id: str) -> sqlite3.Row | None:
        if not self._db_path.is_file():
            return None
        return self._run_db(lambda conn: conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone())

    def _schedule_dispatch_task(self, job_id: str, run_at: float) -> None:
        if self._closed or job_id in self._tasks:
            return
        task = asyncio.create_task(self._run_scheduled_job(job_id, run_at), name=f"nanobot-plugin-job:{job_id}")
        self._tasks[job_id] = task
        task.add_done_callback(lambda _t, jid=job_id: self._tasks.pop(jid, None))

    async def _run_scheduled_job(self, job_id: str, run_at: float) -> None:
        try:
            delay = run_at - time.time()
            if delay > 0:
                await asyncio.sleep(delay)
            if self._closed:
                return

            claimed = await asyncio.to_thread(self._claim_for_dispatch_sync, job_id)
            if claimed is None:
                return
            plugin_name, instructions, title, target_key, target_gen, target_ws = claimed

            parent_key = f"plugin-job:{plugin_name}"
            parent_gen: str | None = None
            effective_ws = self._workspace
            if target_key is not None:
                try:
                    parent_key, parent_gen, _, effective_ws = await self._validate_ordinary_session(
                        target_key,
                        expected_generation=target_gen,
                        expected_workspace=target_ws,
                    )
                except PluginJobError as exc:
                    await asyncio.to_thread(self._settle_job_sync, job_id, status="revoked", error_code=exc.code, error_message=exc.message)
                    return

            if self._subagents is None:
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="failed",
                    error_code="subagent_unavailable",
                    error_message="Subagent execution service is unavailable.",
                )
                return

            policy = SessionPolicy(persist=True, allowed_tools=self._effective_allowed_tools(), strict_workspace_root=True)
            ws_scope = build_workspace_scope(effective_ws, "restricted")
            try:
                task_id, child_key, runner_task = await self._subagents.start_background_task(
                    instructions,
                    parent_key=parent_key,
                    parent_generation=parent_gen,
                    title=title,
                    workspace_scope=ws_scope,
                    session_policy=policy,
                    suppress_notice=True,
                )
            except SubagentControlError as exc:
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="failed",
                    error_code="dispatch_rejected",
                    error_message=_sanitize_error_text(str(exc), "Subagent execution rejected."),
                )
                return

            if not await asyncio.to_thread(self._mark_running_sync, job_id, task_id, child_key):
                with suppress(SubagentControlError, Exception):
                    await self._subagents.cancel(task_id, parent_key)
                return

            try:
                raw_result = await asyncio.shield(runner_task)
            except asyncio.CancelledError:
                with suppress(SubagentControlError, Exception):
                    await self._subagents.cancel(task_id, parent_key)
                raise

            try:
                sub_record = await self._subagents.aget(task_id, parent_key)
                sub_state = sub_record["state"]
                sub_error = sub_record["error"]
            except SubagentControlError:
                sub_state, sub_error = "done", None

            if sub_state == "cancelled":
                await asyncio.to_thread(self._settle_job_sync, job_id, status="cancelled", error_code="cancelled", error_message="Job cancelled.")
            elif sub_state == "interrupted":
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="interrupted",
                    error_code="interrupted",
                    error_message="Job was interrupted before completion.",
                )
            elif sub_state in {"error", "incomplete"}:
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="failed",
                    error_code=sub_state,
                    error_message=_sanitize_error_text(sub_error, "Background job did not complete."),
                )
            else:
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="completed",
                    result_text=(raw_result or "").strip()[:_MAX_RESULT_CHARS],
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Plugin background job {} failed ({})", job_id, type(exc).__name__)
            await asyncio.to_thread(
                self._settle_job_sync,
                job_id,
                status="failed",
                error_code="execution_error",
                error_message="Background job failed during execution.",
            )

    def _claim_for_dispatch_sync(
        self,
        job_id: str,
    ) -> tuple[str, str, str, str | None, str | None, str | None] | None:
        now = time.time()

        def _tx(conn: sqlite3.Connection) -> tuple[str, str, str, str | None, str | None, str | None] | None:
            with _immediate_tx(conn):
                row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                if row is None or str(row["status"]) != "scheduled":
                    return None
                policy = self._verify_plugin_policy_sync(str(row["plugin_name"]), str(row["package_fingerprint"]))
                if not policy.ok:
                    conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'revoked', completed_at = ?, error_code = ?, error_message = ?
                        WHERE job_id = ? AND status = 'scheduled'
                        """,
                        (now, policy.code or "policy_revoked", policy.reason or "Policy revoked.", job_id),
                    )
                    return None
                cur = conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = 'dispatching', dispatch_started_at = ?, dispatch_attempt_id = ?
                    WHERE job_id = ? AND status = 'scheduled'
                    """,
                    (now, secrets.token_hex(8), job_id),
                )
                if cur.rowcount != 1:
                    return None
                return (
                    str(row["plugin_name"]),
                    str(row["instructions"]),
                    str(row["title"]),
                    str(row["target_session_key"]) if row["target_session_key"] else None,
                    str(row["target_session_generation"]) if row["target_session_generation"] else None,
                    str(row["target_workspace_path"]) if row["target_workspace_path"] else None,
                )

        return self._run_db(_tx)

    def _mark_running_sync(self, job_id: str, task_id: str, child_key: str) -> bool:
        def _tx(conn: sqlite3.Connection) -> bool:
            with _immediate_tx(conn):
                cur = conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = 'running', subagent_task_id = ?, subagent_session_key = ?
                    WHERE job_id = ? AND status = 'dispatching'
                    """,
                    (task_id, child_key, job_id),
                )
                return cur.rowcount == 1

        return self._run_db(_tx)

    def _settle_job_sync(
        self,
        job_id: str,
        *,
        status: PluginJobStatus,
        result_text: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> None:
        now = time.time()

        def _tx(conn: sqlite3.Connection) -> None:
            with _immediate_tx(conn):
                conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = ?, completed_at = ?,
                        result_text = COALESCE(?, result_text),
                        error_code = ?, error_message = ?
                    WHERE job_id = ? AND status IN ('dispatching', 'running')
                    """,
                    (status, now, result_text, error_code, error_message, job_id),
                )
                self._prune_history(conn)

        self._run_db(_tx)

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        tasks = list(self._tasks.values())
        self._tasks.clear()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
