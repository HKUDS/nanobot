"""Host-owned durable background job proposals and single-use human approval for Agent Plugins.

Security & lifecycle invariants:
- Single durable SQLite WAL store located outside plugin-owned files (``<config_dir>/plugin-jobs/``).
- Plugins may only propose bounded one-off jobs through their authorized ``job.propose`` runtime
  capability; approval and denial exist strictly on the trusted host surface.
- Untrusted plugin payloads cannot choose raw session keys, filesystem roots, principals,
  privileges, or delivery channels; host policy binds workspace, package fingerprint, and any
  human-selected ordinary conversation (verified by session generation).
- Every execution runs through the Gateway's existing ``SubagentService`` with extension tools,
  ``subagent``, ``clock``, and outbound messaging tools disabled on the child session.
- Atomic SQLite CAS guards single-use approval, dispatch claims, and cancellation races.
  Interrupted ``dispatching``/``running`` jobs recover conservatively as ``interrupted`` on restart
  and are never automatically replayed.
"""

from __future__ import annotations

import asyncio
import json
import re
import secrets
import sqlite3
import time
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from loguru import logger

from nanobot.agent.plugins import (
    agent_plugin_package_fingerprint,
    discover_agent_plugins,
)
from nanobot.agent.subagent import SubagentControlError, SubagentService
from nanobot.config.loader import get_config_path, load_config
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScopeError,
    build_workspace_scope,
    validate_workspace_scope_payload,
)
from nanobot.session.keys import is_internal_session
from nanobot.session.manager import SessionManager, SessionPolicy

if TYPE_CHECKING:
    from nanobot.config.schema import Config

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

_ACTIVE_STATUSES: frozenset[str] = frozenset({"scheduled", "dispatching", "running"})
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
# Positive allowlist of pure-Python workspace-enforced read-only tools.
# Explicitly excludes command execution (including rg/ExecTool), writes,
# cross-session tools, network tools, MCP, plugin tools, and future tools.
BACKGROUND_READONLY_ALLOWED_TOOLS: frozenset[str] = frozenset({
    "read_file",
    "list_dir",
    "find_files",
    "grep",
})
_PROPOSE_ALLOWED_FIELDS: frozenset[str] = frozenset({
    "idempotencyKey",
    "title",
    "instructions",
    "delaySeconds",
    "ttlSeconds",
    "shareResult",
    "requiresSession",
})


class PluginJobError(RuntimeError):
    """Sanitized, secret-free error returned to plugin RPC or host WebUI callers."""

    def __init__(self, code: str, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True, slots=True)
class _PolicyCheckResult:
    ok: bool
    code: str | None = None
    reason: str | None = None
    display_name: str = ""


def _clean_printable(raw: object, *, max_chars: int, field_name: str, allow_newlines: bool) -> str:
    if not isinstance(raw, str):
        raise PluginJobError("invalid_params", f"{field_name} must be a string.", status=400)
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = normalized.strip()
    if not cleaned:
        raise PluginJobError("invalid_params", f"{field_name} must not be empty.", status=400)
    if len(cleaned) > max_chars:
        raise PluginJobError(
            "invalid_params",
            f"{field_name} exceeds {max_chars} characters.",
            status=400,
        )
    for ch in cleaned:
        code = ord(ch)
        if code == 127 or (code < 32 and not (allow_newlines and ch in {"\n", "\t"})):
            raise PluginJobError(
                "invalid_params",
                f"{field_name} contains disallowed control characters.",
                status=400,
            )
    return cleaned


def _sanitize_error_text(raw: str | None, fallback: str) -> str:
    if not raw:
        return fallback
    compact = " ".join(ch for ch in raw.splitlines() if ch.strip()).strip()
    if not compact:
        return fallback
    return compact[:_MAX_ERROR_CHARS]


def _plugin_jobs_db_path(config_path: Path, workspace: Path) -> Path:
    workspace_id = sha256(str(workspace.expanduser().resolve()).encode("utf-8")).hexdigest()[:12]
    jobs_dir = config_path.expanduser().resolve().parent / "plugin-jobs"
    return jobs_dir / f"{workspace_id}.sqlite3"


def _connect_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with suppress(OSError):
        db_path.parent.chmod(0o700)
    conn = sqlite3.connect(str(db_path), timeout=5.0, isolation_level=None)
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
    cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(plugin_jobs)").fetchall()}
    if "target_workspace_path" not in cols:
        conn.execute("ALTER TABLE plugin_jobs ADD COLUMN target_workspace_path TEXT")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_plugin_jobs_status_created "
        "ON plugin_jobs(status, created_at DESC)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_plugin_jobs_plugin_created "
        "ON plugin_jobs(plugin_name, created_at DESC)"
    )
    with suppress(OSError):
        db_path.chmod(0o600)
    return conn


class PluginJobService:
    """Own durable plugin background-job proposals, human approval, and SubagentService dispatch."""

    def __init__(
        self,
        *,
        workspace: Path,
        sessions: SessionManager,
        subagents: SubagentService | None,
        config_path: Path | None = None,
        load_config_fn: Callable[[], Config] | None = None,
        registered_tool_names: Callable[[], frozenset[str]] | None = None,
        default_restrict_to_workspace: bool = True,
    ) -> None:
        self._workspace = workspace.expanduser().resolve()
        self._sessions = sessions
        self._subagents = subagents
        self._config_path = (config_path or get_config_path()).expanduser().resolve()
        self._load_config_fn = load_config_fn or (lambda: load_config(self._config_path))
        self._registered_tool_names = registered_tool_names
        self._default_restrict_to_workspace = default_restrict_to_workspace
        self._db_path = _plugin_jobs_db_path(self._config_path, self._workspace)
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._closed = False
        self._started = False

    def _effective_allowed_tools(self) -> frozenset[str]:
        if self._registered_tool_names is None:
            return BACKGROUND_READONLY_ALLOWED_TOOLS
        return BACKGROUND_READONLY_ALLOWED_TOOLS & self._registered_tool_names()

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

    @property
    def db_path(self) -> Path:
        return self._db_path

    @property
    def workspace_label(self) -> str:
        return self._workspace.name or "workspace"

    def _run_db(self, fn: Callable[[sqlite3.Connection], Any]) -> Any:
        conn = _connect_db(self._db_path)
        try:
            return fn(conn)
        finally:
            conn.close()

    def _verify_plugin_policy_sync(
        self,
        plugin_name: str,
        expected_fingerprint: str,
    ) -> _PolicyCheckResult:
        try:
            cfg = self._load_config_fn()
        except Exception:
            return _PolicyCheckResult(False, "policy_unavailable", "Host configuration could not be read.")
        auth = cfg.plugins.runtime.get(plugin_name)
        if auth is None or not auth.enabled:
            return _PolicyCheckResult(False, "runtime_revoked", "Plugin runtime authorization is disabled.")
        if "job.propose" not in auth.capabilities:
            return _PolicyCheckResult(
                False,
                "capability_revoked",
                "Plugin runtime is not authorized for job proposals.",
            )
        approved_fp = auth.fingerprint.strip().lower()
        if approved_fp != expected_fingerprint.strip().lower():
            return _PolicyCheckResult(
                False,
                "fingerprint_mismatch",
                "Plugin authorization fingerprint changed.",
            )
        plugin = next((p for p in discover_agent_plugins(self._workspace) if p.name == plugin_name), None)
        if plugin is None or plugin.runtime is None or "job.propose" not in plugin.runtime.capabilities:
            return _PolicyCheckResult(
                False,
                "plugin_unavailable",
                "Plugin package is missing or no longer declares job.propose.",
            )
        actual_fp = agent_plugin_package_fingerprint(plugin.root)
        if actual_fp is None or actual_fp != approved_fp:
            return _PolicyCheckResult(
                False,
                "package_modified",
                "Plugin package files changed since authorization.",
            )
        return _PolicyCheckResult(True, display_name=plugin.display_name)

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
            raise PluginJobError(
                "invalid_session",
                "Selected conversation is private, temporary, or non-ordinary.",
                status=400,
            )
        if expected_generation is not None and header.generation != expected_generation:
            raise PluginJobError(
                "session_changed",
                "Target conversation generation changed before dispatch.",
                status=409,
            )
        effective_workspace = self._resolve_session_workspace(header.metadata)
        if expected_workspace is not None and str(effective_workspace) != expected_workspace:
            raise PluginJobError(
                "session_workspace_changed",
                "Target conversation workspace changed before dispatch.",
                status=409,
            )
        raw_title = header.metadata.get("title")
        title = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else cleaned
        return cleaned, header.generation, title[:120], effective_workspace

    async def _list_ordinary_sessions(self) -> list[dict[str, str]]:
        rows = await asyncio.to_thread(self._sessions.list_sessions)
        out: list[dict[str, str]] = []
        for row in rows:
            key = row.get("key")
            if not isinstance(key, str) or not key or is_internal_session(key):
                continue
            header = await self._sessions.state.read_header(key)
            if header is None:
                continue
            metadata: dict[str, Any] = header.metadata
            if not header.policy.persist or not self._sessions.types.public_history(metadata):
                continue
            try:
                resolved_ws = self._resolve_session_workspace(metadata)
            except PluginJobError:
                continue
            raw_title = metadata.get("title")
            title = (
                raw_title.strip()
                if isinstance(raw_title, str) and raw_title.strip()
                else str(row.get("title") or key)
            )
            out.append({
                "key": key,
                "title": title[:120],
                "generation": header.generation,
                "workspace_label": resolved_ws.name or "workspace",
            })
            if len(out) >= 50:
                break
        return out

    def _prune_history(self, conn: sqlite3.Connection) -> None:
        count = int(conn.execute("SELECT COUNT(*) FROM plugin_jobs").fetchone()[0])
        overflow = count - _MAX_HISTORY_RECORDS
        if overflow <= 0:
            return
        terminal_list = ",".join("?" for _ in _TERMINAL_STATUSES)
        conn.execute(
            f"""
            DELETE FROM plugin_jobs
            WHERE job_id IN (
                SELECT job_id FROM plugin_jobs
                WHERE status IN ({terminal_list})
                ORDER BY COALESCE(completed_at, decided_at, created_at) ASC
                LIMIT ?
            )
            """,
            (*sorted(_TERMINAL_STATUSES), overflow),
        )

    def _expire_stale_pending(self, conn: sqlite3.Connection, now: float) -> None:
        conn.execute(
            """
            UPDATE plugin_jobs
            SET status = 'expired',
                completed_at = ?,
                error_code = 'approval_expired',
                error_message = 'Approval request expired before decision.'
            WHERE status = 'pending_approval' AND expires_at <= ?
            """,
            (now, now),
        )

    def _project_for_plugin(
        self,
        row: sqlite3.Row,
        *,
        policy_ok: bool,
        deduplicated: bool = False,
    ) -> dict[str, Any]:
        status = str(row["status"])
        share_allowed = bool(row["share_result"]) and bool(row["approved_share_result"])
        disclosed_result = (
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
            "approvedShareResult": (
                None if row["approved_share_result"] is None else bool(row["approved_share_result"])
            ),
            "requiresSession": bool(row["requires_session"]),
            "createdAt": float(row["created_at"]),
            "expiresAt": float(row["expires_at"]),
            "decidedAt": float(row["decided_at"]) if row["decided_at"] is not None else None,
            "runAt": float(row["run_at"]) if row["run_at"] is not None else None,
            "completedAt": float(row["completed_at"]) if row["completed_at"] is not None else None,
            "result": disclosed_result,
            "errorCode": str(row["error_code"]) if row["error_code"] else None,
            "error": str(row["error_message"]) if row["error_message"] else None,
        }
        if deduplicated:
            payload["deduplicated"] = True
        return payload

    def _project_for_host(
        self,
        row: sqlite3.Row,
        policy: _PolicyCheckResult,
    ) -> dict[str, Any]:
        target_title = str(row["target_session_title"]) if row["target_session_title"] else None
        target_ws_raw = str(row["target_workspace_path"]) if row["target_workspace_path"] else None
        effective_ws_label = (
            (Path(target_ws_raw).name or "workspace")
            if target_ws_raw
            else self.workspace_label
        )
        allowed_tools = sorted(self._effective_allowed_tools())
        capability_mode = "workspace_readonly" if allowed_tools else "reasoning_only"
        destination = (
            f"Conversation: {target_title}"
            if target_title
            else ("Select conversation on approval" if bool(row["requires_session"]) else "Host workspace (read-only)")
        )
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
            "approved_share_result": (
                None if row["approved_share_result"] is None else bool(row["approved_share_result"])
            ),
            "requires_session": bool(row["requires_session"]),
            "created_at": float(row["created_at"]),
            "expires_at": float(row["expires_at"]),
            "decided_at": float(row["decided_at"]) if row["decided_at"] is not None else None,
            "run_at": float(row["run_at"]) if row["run_at"] is not None else None,
            "completed_at": float(row["completed_at"]) if row["completed_at"] is not None else None,
            "workspace_label": effective_ws_label,
            "effective_workspace_label": effective_ws_label,
            "allowed_tools": allowed_tools,
            "capability_mode": capability_mode,
            "destination_label": destination,
            "target_session_key": str(row["target_session_key"]) if row["target_session_key"] else None,
            "target_session_title": target_title,
            "result": str(row["result_text"]) if row["result_text"] is not None else None,
            "error_code": str(row["error_code"]) if row["error_code"] else None,
            "error": str(row["error_message"]) if row["error_message"] else None,
            "policy_valid": policy.ok,
            "policy_reason": None if policy.ok else policy.reason,
        }

    async def start(self) -> None:
        """Recover interrupted/expired jobs after restart and re-arm still-valid scheduled timers."""
        if self._started or self._closed:
            return
        self._started = True
        if not self._db_path.is_file():
            return
        scheduled_rows = await asyncio.to_thread(self._recover_sync)
        for job_id, run_at in scheduled_rows:
            self._schedule_dispatch_task(job_id, run_at)

    def _recover_sync(self) -> list[tuple[str, float]]:
        now = time.time()
        rearm: list[tuple[str, float]] = []

        def _tx(conn: sqlite3.Connection) -> None:
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_stale_pending(conn, now)
                # Interrupted dispatch/running recovery: never assume no work happened and never replay.
                conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = 'interrupted',
                        completed_at = ?,
                        error_code = 'interrupted_restart',
                        error_message = 'Job was interrupted by gateway restart and was not replayed.'
                    WHERE status IN ('dispatching', 'running')
                    """,
                    (now,),
                )
                rows = conn.execute(
                    "SELECT job_id, plugin_name, package_fingerprint, run_at FROM plugin_jobs WHERE status = 'scheduled'"
                ).fetchall()
                for row in rows:
                    policy = self._verify_plugin_policy_sync(
                        str(row["plugin_name"]),
                        str(row["package_fingerprint"]),
                    )
                    if not policy.ok:
                        conn.execute(
                            """
                            UPDATE plugin_jobs
                            SET status = 'revoked',
                                completed_at = ?,
                                error_code = ?,
                                error_message = ?
                            WHERE job_id = ? AND status = 'scheduled'
                            """,
                            (now, policy.code or "policy_revoked", policy.reason or "Policy revoked.", str(row["job_id"])),
                        )
                    else:
                        rearm.append((str(row["job_id"]), float(row["run_at"] or now)))
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise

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
        if params.keys() - _PROPOSE_ALLOWED_FIELDS:
            raise PluginJobError(
                "invalid_params",
                "Job proposal contains unsupported or host-owned fields.",
                status=400,
            )

        raw_key = params.get("idempotencyKey")
        if not isinstance(raw_key, str) or _IDEMPOTENCY_KEY_RE.fullmatch(raw_key) is None:
            raise PluginJobError(
                "invalid_params",
                "idempotencyKey must be 1..96 safe identifier characters.",
                status=400,
            )
        title = _clean_printable(params.get("title"), max_chars=_MAX_TITLE_CHARS, field_name="title", allow_newlines=False)
        instructions = _clean_printable(
            params.get("instructions"),
            max_chars=_MAX_INSTRUCTIONS_CHARS,
            field_name="instructions",
            allow_newlines=True,
        )
        raw_delay = params.get("delaySeconds", 0)
        if type(raw_delay) is not int or not (0 <= raw_delay <= _MAX_DELAY_SECONDS):
            raise PluginJobError(
                "invalid_params",
                f"delaySeconds must be an integer between 0 and {_MAX_DELAY_SECONDS}.",
                status=400,
            )
        raw_ttl = params.get("ttlSeconds", _DEFAULT_TTL_SECONDS)
        if type(raw_ttl) is not int or not (_MIN_TTL_SECONDS <= raw_ttl <= _MAX_TTL_SECONDS):
            raise PluginJobError(
                "invalid_params",
                f"ttlSeconds must be an integer between {_MIN_TTL_SECONDS} and {_MAX_TTL_SECONDS}.",
                status=400,
            )
        raw_share = params.get("shareResult", True)
        if type(raw_share) is not bool:
            raise PluginJobError("invalid_params", "shareResult must be a boolean.", status=400)
        raw_req_session = params.get("requiresSession", False)
        if type(raw_req_session) is not bool:
            raise PluginJobError("invalid_params", "requiresSession must be a boolean.", status=400)

        payload_hash = sha256(
            json.dumps(
                {
                    "title": title,
                    "instructions": instructions,
                    "delaySeconds": raw_delay,
                    "shareResult": raw_share,
                    "requiresSession": raw_req_session,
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
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    existing = conn.execute(
                        "SELECT * FROM plugin_jobs WHERE plugin_name = ? AND idempotency_key = ?",
                        (plugin_name, raw_key),
                    ).fetchone()
                    if existing is not None:
                        if str(existing["payload_hash"]) != payload_hash:
                            raise PluginJobError(
                                "idempotency_conflict",
                                "idempotencyKey was already used with different job parameters.",
                                status=409,
                            )
                        conn.execute("COMMIT")
                        return self._project_for_plugin(existing, policy_ok=True, deduplicated=True)

                    pending_count = int(
                        conn.execute(
                            "SELECT COUNT(*) FROM plugin_jobs WHERE plugin_name = ? AND status = 'pending_approval'",
                            (plugin_name,),
                        ).fetchone()[0]
                    )
                    if pending_count >= _MAX_PENDING_PER_PLUGIN:
                        raise PluginJobError(
                            "quota_exceeded",
                            "Too many pending background job proposals for this plugin.",
                            status=429,
                        )
                    active_count = int(
                        conn.execute(
                            "SELECT COUNT(*) FROM plugin_jobs WHERE plugin_name = ? AND status IN ('scheduled','dispatching','running')",
                            (plugin_name,),
                        ).fetchone()[0]
                    )
                    if active_count >= _MAX_ACTIVE_PER_PLUGIN:
                        raise PluginJobError(
                            "quota_exceeded",
                            "Too many active background jobs for this plugin.",
                            status=429,
                        )

                    job_id = f"job_{secrets.token_hex(12)}"
                    expires_at = now + float(raw_ttl)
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
                            raw_key,
                            payload_hash,
                            title,
                            instructions,
                            raw_delay,
                            1 if raw_share else 0,
                            1 if raw_req_session else 0,
                            now,
                            expires_at,
                        ),
                    )
                    self._prune_history(conn)
                    row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    conn.execute("COMMIT")
                    assert row is not None
                    return self._project_for_plugin(row, policy_ok=True, deduplicated=False)
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            return cast(dict[str, Any], self._run_db(_tx))

        return await asyncio.to_thread(_apply)

    async def get_for_plugin(
        self,
        *,
        plugin_name: str,
        plugin_fingerprint: str,
        job_id: str,
    ) -> dict[str, Any]:
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)
        if not self._db_path.is_file():
            raise PluginJobError("not_found", "Job not found.", status=404)

        def _query() -> dict[str, Any]:
            policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    row = conn.execute(
                        "SELECT * FROM plugin_jobs WHERE job_id = ? AND plugin_name = ?",
                        (job_id, plugin_name),
                    ).fetchone()
                    conn.execute("COMMIT")
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    return self._project_for_plugin(row, policy_ok=policy.ok)
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            return cast(dict[str, Any], self._run_db(_tx))

        return await asyncio.to_thread(_query)

    async def list_for_plugin(
        self,
        *,
        plugin_name: str,
        plugin_fingerprint: str,
        limit: int = 20,
    ) -> dict[str, Any]:
        if type(limit) is not int or not (1 <= limit <= 50):
            raise PluginJobError("invalid_params", "limit must be an integer between 1 and 50.", status=400)
        if not self._db_path.is_file():
            return {"jobs": []}

        def _query() -> dict[str, Any]:
            policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    rows = conn.execute(
                        "SELECT * FROM plugin_jobs WHERE plugin_name = ? ORDER BY created_at DESC LIMIT ?",
                        (plugin_name, limit),
                    ).fetchall()
                    conn.execute("COMMIT")
                    return {"jobs": [self._project_for_plugin(r, policy_ok=policy.ok) for r in rows]}
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            return cast(dict[str, Any], self._run_db(_tx))

        return await asyncio.to_thread(_query)

    async def list_for_host(self, *, limit: int = 60) -> dict[str, Any]:
        if not self._db_path.is_file():
            return {
                "jobs": [],
                "sessions": await self._list_ordinary_sessions(),
            }

        def _query() -> list[dict[str, Any]]:
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> list[sqlite3.Row]:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    rows = conn.execute(
                        "SELECT * FROM plugin_jobs ORDER BY created_at DESC LIMIT ?",
                        (min(max(limit, 1), _MAX_HISTORY_RECORDS),),
                    ).fetchall()
                    conn.execute("COMMIT")
                    return rows
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            rows = cast(list[sqlite3.Row], self._run_db(_tx))
            policy_cache: dict[tuple[str, str], _PolicyCheckResult] = {}
            jobs_out: list[dict[str, Any]] = []
            for row in rows:
                key = (str(row["plugin_name"]), str(row["package_fingerprint"]))
                policy = policy_cache.get(key)
                if policy is None:
                    policy = self._verify_plugin_policy_sync(key[0], key[1])
                    policy_cache[key] = policy
                jobs_out.append(self._project_for_host(row, policy))
            return jobs_out

        jobs_out = await asyncio.to_thread(_query)
        return {
            "jobs": jobs_out,
            "sessions": await self._list_ordinary_sessions(),
        }

    async def approve(
        self,
        *,
        job_id: str,
        session_key: str | None = None,
        share_result: bool | None = None,
    ) -> dict[str, Any]:
        """Single-use host-only approval committing an atomic CAS transition to ``scheduled``."""
        if self._closed:
            raise PluginJobError("service_closed", "Background job service is stopping.", status=503)
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)
        if share_result is not None and type(share_result) is not bool:
            raise PluginJobError("invalid_params", "shareResult must be a boolean.", status=400)

        existing_row = await asyncio.to_thread(self._fetch_job_sync, job_id)
        if existing_row is None:
            raise PluginJobError("not_found", "Job not found.", status=404)

        requires_session = bool(existing_row["requires_session"])
        bound_session_key: str | None = None
        bound_session_gen: str | None = None
        bound_session_title: str | None = None
        bound_workspace_path: str = str(self._workspace)
        if isinstance(session_key, str) and session_key.strip():
            bound_session_key, bound_session_gen, bound_session_title, resolved_ws = (
                await self._validate_ordinary_session(session_key)
            )
            bound_workspace_path = str(resolved_ws)
        elif requires_session:
            raise PluginJobError(
                "session_required",
                "Select an authorized ordinary conversation before approving this task.",
                status=400,
            )

        def _commit() -> tuple[dict[str, Any], float]:
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> tuple[dict[str, Any], float]:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    status = str(row["status"])
                    if status != "pending_approval":
                        raise PluginJobError(
                            "already_decided",
                            f"Job can no longer be approved (current status: {status}).",
                            status=409,
                        )
                    policy = self._verify_plugin_policy_sync(
                        str(row["plugin_name"]),
                        str(row["package_fingerprint"]),
                    )
                    if not policy.ok:
                        conn.execute(
                            """
                            UPDATE plugin_jobs
                            SET status = 'revoked',
                                decided_at = ?,
                                completed_at = ?,
                                error_code = ?,
                                error_message = ?
                            WHERE job_id = ? AND status = 'pending_approval'
                            """,
                            (now, now, policy.code or "policy_revoked", policy.reason or "Policy revoked.", job_id),
                        )
                        conn.execute("COMMIT")
                        raise PluginJobError(
                            policy.code or "policy_revoked",
                            policy.reason or "Plugin authorization or package changed.",
                            status=403,
                        )

                    requested_share = bool(row["share_result"])
                    approved_share = requested_share if share_result is None else (requested_share and share_result)
                    run_at = now + float(int(row["delay_seconds"]))
                    cursor = conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'scheduled',
                            decided_at = ?,
                            run_at = ?,
                            approved_share_result = ?,
                            target_session_key = ?,
                            target_session_generation = ?,
                            target_session_title = ?,
                            target_workspace_path = ?
                        WHERE job_id = ? AND status = 'pending_approval' AND expires_at > ?
                        """,
                        (
                            now,
                            run_at,
                            1 if approved_share else 0,
                            bound_session_key,
                            bound_session_gen,
                            bound_session_title,
                            bound_workspace_path,
                            job_id,
                            now,
                        ),
                    )
                    if cursor.rowcount != 1:
                        raise PluginJobError("already_decided", "Job was already decided or expired.", status=409)
                    updated = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    conn.execute("COMMIT")
                    assert updated is not None
                    return self._project_for_host(updated, policy), run_at
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            return cast(tuple[dict[str, Any], float], self._run_db(_tx))

        projected, run_at = await asyncio.to_thread(_commit)
        self._schedule_dispatch_task(job_id, run_at)
        return projected

    async def deny(self, *, job_id: str) -> dict[str, Any]:
        """Single-use host-only denial guaranteeing zero execution."""
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)
        if not self._db_path.is_file():
            raise PluginJobError("not_found", "Job not found.", status=404)

        def _commit() -> dict[str, Any]:
            now = time.time()

            def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    cursor = conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'denied',
                            decided_at = ?,
                            completed_at = ?,
                            error_code = 'denied_by_user',
                            error_message = 'Denied by host operator.'
                        WHERE job_id = ? AND status = 'pending_approval'
                        """,
                        (now, now, job_id),
                    )
                    row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    conn.execute("COMMIT")
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    if cursor.rowcount != 1:
                        raise PluginJobError(
                            "already_decided",
                            f"Job can no longer be denied (current status: {row['status']}).",
                            status=409,
                        )
                    policy = self._verify_plugin_policy_sync(
                        str(row["plugin_name"]),
                        str(row["package_fingerprint"]),
                    )
                    return self._project_for_host(row, policy)
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            return cast(dict[str, Any], self._run_db(_tx))

        return await asyncio.to_thread(_commit)

    async def cancel(
        self,
        *,
        job_id: str,
        plugin_name: str | None = None,
        plugin_fingerprint: str | None = None,
    ) -> dict[str, Any]:
        """Cancel a pending, scheduled, dispatching, or running job (host or owning plugin)."""
        if _JOB_ID_RE.fullmatch(job_id) is None:
            raise PluginJobError("invalid_params", "Invalid jobId.", status=400)

        def _mark_cancelled() -> tuple[sqlite3.Row, str | None, str | None, bool]:
            now = time.time()
            policy_ok = True
            if plugin_name is not None and plugin_fingerprint is not None:
                policy = self._verify_plugin_policy_sync(plugin_name, plugin_fingerprint)
                policy_ok = policy.ok
                if not policy.ok:
                    raise PluginJobError(
                        policy.code or "not_authorized",
                        policy.reason or "Plugin is not authorized.",
                        status=403,
                    )
            if not self._db_path.is_file():
                raise PluginJobError("not_found", "Job not found.", status=404)

            def _tx(conn: sqlite3.Connection) -> tuple[sqlite3.Row, str | None, str | None, bool]:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    self._expire_stale_pending(conn, now)
                    if plugin_name is not None:
                        row = conn.execute(
                            "SELECT * FROM plugin_jobs WHERE job_id = ? AND plugin_name = ?",
                            (job_id, plugin_name),
                        ).fetchone()
                    else:
                        row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    if row is None:
                        raise PluginJobError("not_found", "Job not found.", status=404)
                    status = str(row["status"])
                    subagent_task_id = str(row["subagent_task_id"]) if row["subagent_task_id"] else None
                    parent_owner = (
                        str(row["target_session_key"])
                        if row["target_session_key"]
                        else f"plugin-job:{row['plugin_name']}"
                    )
                    if status in _TERMINAL_STATUSES:
                        conn.execute("COMMIT")
                        return row, None, None, policy_ok

                    conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'cancelled',
                            completed_at = ?,
                            error_code = 'cancelled',
                            error_message = 'Job cancelled.'
                        WHERE job_id = ? AND status IN ('pending_approval', 'scheduled', 'dispatching', 'running')
                        """,
                        (now, job_id),
                    )
                    updated = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                    conn.execute("COMMIT")
                    assert updated is not None
                    return updated, subagent_task_id, parent_owner, policy_ok
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

            return cast(tuple[sqlite3.Row, str | None, str | None, bool], self._run_db(_tx))

        row, subagent_task_id, parent_owner, policy_ok = await asyncio.to_thread(_mark_cancelled)

        task = self._tasks.pop(job_id, None)
        if task is not None and not task.done():
            task.cancel()
        if subagent_task_id and parent_owner and self._subagents is not None:
            with suppress(SubagentControlError, Exception):
                await self._subagents.cancel(subagent_task_id, parent_owner)
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)

        if plugin_name is not None:
            return self._project_for_plugin(row, policy_ok=policy_ok)
        policy = await asyncio.to_thread(
            self._verify_plugin_policy_sync,
            str(row["plugin_name"]),
            str(row["package_fingerprint"]),
        )
        return self._project_for_host(row, policy)

    def _fetch_job_sync(self, job_id: str) -> sqlite3.Row | None:
        if not self._db_path.is_file():
            return None
        return cast(
            sqlite3.Row | None,
            self._run_db(lambda conn: conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()),
        )

    def _schedule_dispatch_task(self, job_id: str, run_at: float) -> None:
        if self._closed or job_id in self._tasks:
            return
        task = asyncio.create_task(
            self._run_scheduled_job(job_id, run_at),
            name=f"nanobot-plugin-job:{job_id}",
        )
        self._tasks[job_id] = task
        task.add_done_callback(lambda _t, jid=job_id: self._tasks.pop(jid, None))

    async def _run_scheduled_job(self, job_id: str, run_at: float) -> None:
        try:
            delay = run_at - time.time()
            if delay > 0:
                await asyncio.sleep(delay)
            if self._closed:
                return

            # 1. Atomically claim scheduled -> dispatching BEFORE calling SubagentService.
            claimed = await asyncio.to_thread(self._claim_for_dispatch_sync, job_id)
            if claimed is None:
                return
            (
                plugin_name,
                instructions,
                title,
                target_session_key,
                target_session_gen,
                target_workspace_path,
            ) = claimed

            # 2. Re-check target session generation and workspace scope if bound to an ordinary conversation.
            parent_key = f"plugin-job:{plugin_name}"
            parent_gen: str | None = None
            effective_workspace = self._workspace
            if target_session_key is not None:
                try:
                    parent_key, parent_gen, _, effective_workspace = await self._validate_ordinary_session(
                        target_session_key,
                        expected_generation=target_session_gen,
                        expected_workspace=target_workspace_path,
                    )
                except PluginJobError as exc:
                    await asyncio.to_thread(
                        self._settle_job_sync,
                        job_id,
                        status="revoked",
                        error_code=exc.code,
                        error_message=exc.message,
                    )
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

            allowed_tools = self._effective_allowed_tools()
            policy = SessionPolicy(
                persist=True,
                allowed_tools=allowed_tools,
                strict_workspace_root=True,
            )
            workspace_scope = build_workspace_scope(effective_workspace, "restricted")

            try:
                task_id, child_key, runner_task = await self._subagents.start_background_task(
                    instructions,
                    parent_key=parent_key,
                    parent_generation=parent_gen,
                    title=title,
                    workspace_scope=workspace_scope,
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

            # 3. CAS dispatching -> running; if cancelled mid-dispatch, stop child immediately!
            transitioned = await asyncio.to_thread(
                self._mark_running_sync,
                job_id,
                task_id,
                child_key,
            )
            if not transitioned:
                with suppress(SubagentControlError, Exception):
                    await self._subagents.cancel(task_id, parent_key)
                return

            try:
                raw_result = await asyncio.shield(runner_task)
            except asyncio.CancelledError:
                with suppress(SubagentControlError, Exception):
                    await self._subagents.cancel(task_id, parent_key)
                raise

            # Read final SubagentRecord state so errors/cancellations are reported honestly.
            try:
                sub_record = await self._subagents.aget(task_id, parent_key)
                sub_state = sub_record["state"]
                sub_error = sub_record["error"]
            except SubagentControlError:
                sub_state = "done"
                sub_error = None

            if sub_state == "cancelled":
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="cancelled",
                    error_code="cancelled",
                    error_message="Job cancelled.",
                )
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
                bounded_result = (raw_result or "").strip()[:_MAX_RESULT_CHARS]
                await asyncio.to_thread(
                    self._settle_job_sync,
                    job_id,
                    status="completed",
                    result_text=bounded_result,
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
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute("SELECT * FROM plugin_jobs WHERE job_id = ?", (job_id,)).fetchone()
                if row is None or str(row["status"]) != "scheduled":
                    conn.execute("COMMIT")
                    return None
                policy = self._verify_plugin_policy_sync(
                    str(row["plugin_name"]),
                    str(row["package_fingerprint"]),
                )
                if not policy.ok:
                    conn.execute(
                        """
                        UPDATE plugin_jobs
                        SET status = 'revoked',
                            completed_at = ?,
                            error_code = ?,
                            error_message = ?
                        WHERE job_id = ? AND status = 'scheduled'
                        """,
                        (now, policy.code or "policy_revoked", policy.reason or "Policy revoked.", job_id),
                    )
                    conn.execute("COMMIT")
                    return None
                attempt_id = secrets.token_hex(8)
                cursor = conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = 'dispatching',
                        dispatch_started_at = ?,
                        dispatch_attempt_id = ?
                    WHERE job_id = ? AND status = 'scheduled'
                    """,
                    (now, attempt_id, job_id),
                )
                conn.execute("COMMIT")
                if cursor.rowcount != 1:
                    return None
                return (
                    str(row["plugin_name"]),
                    str(row["instructions"]),
                    str(row["title"]),
                    str(row["target_session_key"]) if row["target_session_key"] else None,
                    str(row["target_session_generation"]) if row["target_session_generation"] else None,
                    str(row["target_workspace_path"]) if row["target_workspace_path"] else None,
                )
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise

        return cast(tuple[str, str, str, str | None, str | None, str | None] | None, self._run_db(_tx))

    def _mark_running_sync(self, job_id: str, task_id: str, child_key: str) -> bool:
        def _tx(conn: sqlite3.Connection) -> bool:
            conn.execute("BEGIN IMMEDIATE")
            try:
                cursor = conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = 'running',
                        subagent_task_id = ?,
                        subagent_session_key = ?
                    WHERE job_id = ? AND status = 'dispatching'
                    """,
                    (task_id, child_key, job_id),
                )
                conn.execute("COMMIT")
                return cursor.rowcount == 1
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise

        return bool(self._run_db(_tx))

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
            conn.execute("BEGIN IMMEDIATE")
            try:
                conn.execute(
                    """
                    UPDATE plugin_jobs
                    SET status = ?,
                        completed_at = ?,
                        result_text = COALESCE(?, result_text),
                        error_code = ?,
                        error_message = ?
                    WHERE job_id = ? AND status IN ('dispatching', 'running')
                    """,
                    (status, now, result_text, error_code, error_message, job_id),
                )
                self._prune_history(conn)
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise

        self._run_db(_tx)

    async def aclose(self) -> None:
        """Stop scheduled timers and await active wrappers cleanly without losing durable state."""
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
