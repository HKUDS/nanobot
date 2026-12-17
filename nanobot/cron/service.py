import asyncio
import json
import threading
import time
import uuid
from copy import deepcopy
from dataclasses import asdict, replace
from datetime import datetime
from pathlib import Path
from types import EllipsisType
from typing import Any, Callable, Coroutine, Literal, cast

from filelock import FileLock
from loguru import logger

from nanobot.cron.binding import CronBinding, CronBindingError, binding_revision
from nanobot.cron.session_turns import is_bound_cron_job
from nanobot.cron.types import (
    CronJob,
    CronJobState,
    CronPayload,
    CronRunRecord,
    CronRunResult,
    CronSchedule,
    CronStore,
)
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META
from nanobot.utils.atomic_file import read_atomic_bytes
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.helpers import atomic_write_text
from nanobot.utils.run_records import (
    delete_run_records,
    prune_job_run_records,
)
from nanobot.utils.run_records import (
    write_run_record as write_automation_run_record,
)


class CronJobSkippedError(Exception):
    """Raised by cron callbacks when a job was intentionally skipped."""


class _UnreadableStoreError(RuntimeError):
    pass


def _now_ms() -> int:
    return int(time.time() * 1000)


def _compute_next_run(schedule: CronSchedule, now_ms: int) -> int | None:
    if schedule.kind == "at":
        return schedule.at_ms if schedule.at_ms and schedule.at_ms > now_ms else None

    if schedule.kind == "every":
        if not schedule.every_ms or schedule.every_ms <= 0:
            return None
        return now_ms + schedule.every_ms

    if schedule.kind == "cron" and schedule.expr:
        try:
            from zoneinfo import ZoneInfo

            from croniter import croniter
            # Use caller-provided reference time for deterministic scheduling
            base_time = now_ms / 1000
            tz = ZoneInfo(schedule.tz) if schedule.tz else datetime.now().astimezone().tzinfo
            base_dt = datetime.fromtimestamp(base_time, tz=tz)
            cron = croniter(schedule.expr, base_dt)
            next_dt = cron.get_next(datetime)
            return int(next_dt.timestamp() * 1000)
        except Exception:
            return None

    return None


def _resume_next_run(schedule: CronSchedule, persisted_ms: int | None, now_ms: int) -> int | None:
    """Return the next run for a reloaded job, keeping a pending interval run.

    ``every`` schedules are relative to the previous run, so recomputing them
    from ``now`` on every startup postpones the job by a full interval each
    time the gateway restarts. A persisted next run is kept while it is still
    in the future and no more than one interval away; anything else falls back
    to :func:`_compute_next_run`.
    """
    if (
        schedule.kind == "every"
        and schedule.every_ms
        and schedule.every_ms > 0
        and persisted_ms is not None
        and now_ms < persisted_ms <= now_ms + schedule.every_ms
    ):
        return persisted_ms
    return _compute_next_run(schedule, now_ms)


def _validate_schedule_for_add(schedule: CronSchedule) -> None:
    if schedule.tz and schedule.kind != "cron":
        raise ValueError("tz can only be used with cron schedules")
    if schedule.kind == "every" and (schedule.every_ms is None or schedule.every_ms <= 0):
        raise ValueError("every schedule requires a positive 'every_ms'")

    if schedule.kind == "cron":
        if not schedule.expr or not schedule.expr.strip():
            raise ValueError("cron schedule requires a non-empty 'expr'")
        try:
            from croniter import croniter

            croniter(schedule.expr)
        except Exception as exc:
            raise ValueError(f"invalid cron expression '{schedule.expr}': {exc}") from None
        if schedule.tz:
            try:
                from zoneinfo import ZoneInfo

                ZoneInfo(schedule.tz)
            except Exception:
                raise ValueError(f"unknown timezone '{schedule.tz}'") from None


def _has_legacy_delivery_context(payload: CronPayload) -> bool:
    return bool(payload.deliver or payload.channel or payload.to or payload.channel_meta)


def _legacy_session_key(payload: CronPayload) -> str | None:
    if payload.session_key:
        return payload.session_key
    if payload.channel and payload.to:
        return f"{payload.channel}:{payload.to}"
    return None


def _disable_malformed_legacy_job(job: CronJob) -> None:
    reason = "legacy cron payload is missing channel/to; recreate it from a chat session"
    job.payload.deliver = False
    job.payload.channel = None
    job.payload.to = None
    job.payload.channel_meta = {}
    job.enabled = False
    job.state.next_run_at_ms = None
    job.state.last_status = "error"
    job.state.last_error = reason
    logger.warning("Cron: disabled malformed legacy job '{}' ({}): {}", job.name, job.id, reason)


def _persistable_origin_metadata(metadata: dict[str, Any]) -> dict[str, Any]:
    snapshot: dict[str, Any] = {}
    for key, value in metadata.items():
        if key == RUNTIME_CONTEXT_INPUT_META:
            continue
        try:
            snapshot[key] = json.loads(json.dumps(value, ensure_ascii=False, allow_nan=False))
        except (TypeError, ValueError, RecursionError):
            continue
    return snapshot


def _normalize_agent_turn_job(job: CronJob) -> bool:
    """Make routing metadata persistable and migrate legacy user cron payloads.

    Pre-bound user cron jobs stored their delivery target in ``channel``/``to``.
    Normal user-created legacy jobs always have those fields; if they are
    missing, keep the record for inspection but disable it instead of preserving
    a runtime legacy execution path.
    """
    payload = job.payload
    origin_metadata = _persistable_origin_metadata(payload.origin_metadata)
    changed = origin_metadata != payload.origin_metadata
    payload.origin_metadata = origin_metadata

    if payload.kind != "agent_turn" or not _has_legacy_delivery_context(payload):
        return changed

    if not payload.channel or not payload.to:
        _disable_malformed_legacy_job(job)
        return True

    payload.session_key = _legacy_session_key(payload)
    payload.origin_channel = payload.origin_channel or payload.channel
    payload.origin_chat_id = payload.origin_chat_id or payload.to
    if not payload.origin_metadata:
        payload.origin_metadata = _persistable_origin_metadata(payload.channel_meta or {})

    payload.deliver = False
    payload.channel = None
    payload.to = None
    payload.channel_meta = {}
    job.updated_at_ms = max(job.updated_at_ms, _now_ms())
    logger.info("Cron: migrated legacy job '{}' ({}) to session-bound payload", job.name, job.id)
    return True


class CronService:
    """Service for managing and executing scheduled jobs."""

    _MAX_RUN_HISTORY = 20
    _DEFAULT_MAX_CONCURRENT_CHECKS = 8
    _SAVE_COALESCE_SECONDS = 0.5
    _UNBOUND_AGENT_JOB_REASON = (
        "agent cron payload is missing bound session delivery context; "
        "recreate it from a chat session"
    )

    def __init__(
        self,
        store_path: Path,
        on_job: Callable[[CronJob], Coroutine[Any, Any, str | CronRunResult | None]] | None = None,
        max_sleep_ms: int = 300_000,
        *,
        admission: RuntimeAdmission | None = None,
        max_concurrent_checks: int = _DEFAULT_MAX_CONCURRENT_CHECKS,
    ):
        if max_concurrent_checks < 1:
            raise ValueError("max_concurrent_checks must be positive")
        self.admission = admission if admission is not None else RuntimeAdmission()
        self.store_path = store_path
        self._action_path = store_path.parent / "action.jsonl"
        self._run_records_dir = store_path.parent / "runs"
        self._lock = FileLock(str(self._action_path.parent) + ".lock")
        self._io_lock = threading.Lock()
        self.on_job = on_job
        self._store: CronStore | None = None
        self._timer_task: asyncio.Task[None] | None = None
        self._running = False
        self._serial_executions = 0
        self._checks: dict[str, asyncio.Task[None]] = {}
        self._checks_executing: set[str] = set()
        self._inline_jobs: set[str] = set()
        self._max_concurrent_checks = max_concurrent_checks
        self._check_slots = asyncio.Semaphore(max_concurrent_checks)
        self._store_dirty = False
        self._store_generation = 0
        self._store_written_generation = 0
        self._io_written_generation = 0
        self._save_task: asyncio.Task[None] | None = None
        self._save_waiters: list[tuple[int, asyncio.Future[None]]] = []
        self._flush_now_event = asyncio.Event()
        self._immediate_flush = False
        self._pruned_run_jobs: set[str] = set()
        self._pending_deleted_run_ids: list[str] = []
        self._pending_pruned_run_jobs: dict[str, tuple[str, ...]] = {}
        self._suspended_system_jobs: set[str] = set()
        self.max_sleep_ms = max_sleep_ms

    @property
    def _active_executions(self) -> int:
        return self._serial_executions + len(self._checks) + len(self._inline_jobs)

    def _should_persist_store(self) -> bool:
        return self._running or self._active_executions > 0

    def _is_unbound_agent_job(self, job: CronJob) -> bool:
        return job.payload.kind == "agent_turn" and not is_bound_cron_job(job)

    def _enforce_agent_binding(self, job: CronJob) -> bool:
        if not self._is_unbound_agent_job(job):
            return False
        if (
            not job.enabled
            and job.state.next_run_at_ms is None
            and job.state.last_status == "error"
            and job.state.last_error
        ):
            return False

        job.enabled = False
        job.state.next_run_at_ms = None
        job.state.last_status = "error"
        job.state.last_error = self._UNBOUND_AGENT_JOB_REASON
        job.updated_at_ms = max(job.updated_at_ms, _now_ms())
        logger.warning(
            "Cron: disabled unbound agent job '{}' ({}): {}",
            job.name,
            job.id,
            self._UNBOUND_AGENT_JOB_REASON,
        )
        return True

    def _enforce_store_agent_bindings(self) -> bool:
        if not self._store:
            return False
        changed = False
        for job in self._store.jobs:
            changed = self._enforce_agent_binding(job) or changed
        return changed

    def _load_jobs(self) -> CronStore:
        """A missing store starts empty; an unreadable store needs manual recovery."""
        store = CronStore()
        if self.store_path.exists():
            try:
                data = json.loads(read_atomic_bytes(self.store_path).decode("utf-8"))
                store.version = data.get("version", 1)
                imports: object = data.get("completedImports", [])
                if not isinstance(imports, list):
                    raise ValueError("invalid completed cron imports")
                for key in cast(list[object], imports):
                    if not isinstance(key, str):
                        raise ValueError("invalid completed cron import key")
                    store.completed_imports.append(key)
                for j in data.get("jobs", []):
                    job = CronJob.from_store_dict(j)
                    _normalize_agent_turn_job(job)
                    store.jobs.append(job)
            except OSError as read_error:
                # A sharing violation during replacement is not evidence of corrupt data.
                raise _UnreadableStoreError(
                    f"Could not read cron store at {self.store_path}: {read_error}"
                ) from read_error
            except Exception as load_error:
                backup = self.store_path.with_suffix(
                    self.store_path.suffix + f".corrupt-{int(time.time())}"
                )
                try:
                    self.store_path.rename(backup)
                except OSError as rename_error:
                    recovery = f"Backup rename failed ({rename_error}); inspect the original path."
                else:
                    recovery = f"Inspect the backup at {backup}."
                message = (
                    f"Could not load cron store at {self.store_path} (possibly corrupt). "
                    f"{recovery} Repair or restore jobs.json manually."
                )
                logger.exception(message)
                raise _UnreadableStoreError(message) from load_error
        return store

    def _merge_action(self, store: CronStore) -> None:
        if not self._action_path.exists():
            return

        jobs_map = {job.id: job for job in store.jobs}

        def _update(params: dict[str, Any]) -> None:
            j = CronJob.from_dict(params)
            _normalize_agent_turn_job(j)
            current = jobs_map.get(j.id)
            if current and j.payload.binding_version < current.payload.binding_version:
                logger.warning("Cron: ignored stale update for moved job {}", j.id)
                return
            jobs_map[j.id] = j

        def _del(params: dict[str, Any]) -> None:
            job_id = params.get("job_id")
            if isinstance(job_id, str) and job_id:
                jobs_map.pop(job_id, None)

        with self._lock:
            with open(self._action_path, "r", encoding="utf-8") as f:
                changed = False
                for line in f:
                    try:
                        line = line.strip()
                        action = json.loads(line)
                        if "action" not in action:
                            continue
                        if action["action"] == "del":
                            _del(action.get("params", {}))
                        else:
                            _update(action.get("params", {}))
                        changed = True
                    except Exception:
                        logger.exception("load action line error")
                        continue
            store.jobs = list(jobs_map.values())
            if self._should_persist_store() and changed:
                # Keep accepted actions recoverable until the merged snapshot is durable.
                self._save_store()
                self._action_path.write_text("", encoding="utf-8")
        return

    def _load_store(self, *, reload_during_execution: bool = False) -> CronStore:
        """Reload external edits between executions without replacing a live or unsaved snapshot."""
        # Never replace state that a previous save failed to persist.  Reloading
        # the older on-disk snapshot here could make an already executed job due
        # again and repeat its side effect.
        if self._store_dirty and self._store:
            return self._store
        if self._active_executions > 0 and self._store and not reload_during_execution:
            return self._store
        try:
            self._store = self._load_jobs()
        except _UnreadableStoreError:
            if self._store is None:
                raise
            return self._store
        self._merge_action(self._store)
        if self._enforce_store_agent_bindings() and self._should_persist_store():
            self._save_store()

        return self._store

    @staticmethod
    def _serialize_store(store: CronStore) -> str:
        data = {
            "version": store.version,
            "completedImports": store.completed_imports,
            "jobs": [job.to_store_dict() for job in store.jobs],
        }
        return json.dumps(data, indent=2, ensure_ascii=False)

    def _next_store_generation(self) -> int:
        self._store_generation += 1
        return self._store_generation

    def _write_serialized(self, content: str, *, generation: int | None = None) -> bool:
        with self._io_lock:
            if generation is not None and generation < self._io_written_generation:
                return False
            self.store_path.parent.mkdir(parents=True, exist_ok=True)
            self._atomic_write(self.store_path, content)
            if generation is not None:
                self._io_written_generation = max(self._io_written_generation, generation)
            return True

    def _take_pending_run_prunes(self) -> tuple[list[str], dict[str, tuple[str, ...]]]:
        deleted = self._pending_deleted_run_ids
        pruned = self._pending_pruned_run_jobs
        self._pending_deleted_run_ids = []
        self._pending_pruned_run_jobs = {}
        return deleted, pruned

    def _run_pending_prunes(
        self,
        deleted_run_ids: list[str],
        pruned_jobs: dict[str, tuple[str, ...]],
    ) -> None:
        if deleted_run_ids:
            delete_run_records(self._run_records_dir, deleted_run_ids)
        for job_id, keep_ids in pruned_jobs.items():
            prune_job_run_records(
                self._run_records_dir,
                job_id,
                keep_run_ids=keep_ids,
                max_keep=self._MAX_RUN_HISTORY,
            )

    def _save_store(self) -> None:
        if not self._store:
            return

        # Set this before serialization/write so every exceptional exit keeps
        # the in-memory snapshot authoritative until a later save succeeds.
        self._store_dirty = True
        self._write_store(self._store)
        gen = self._store_generation
        self._store_written_generation = max(self._store_written_generation, gen)
        if self._store_written_generation >= self._store_generation:
            self._store_dirty = False
            self._flush_now_event.set()
        deleted_run_ids, pruned_jobs = self._take_pending_run_prunes()
        if deleted_run_ids or pruned_jobs:
            self._run_pending_prunes(deleted_run_ids, pruned_jobs)

    async def _save_store_async(self, *, coalesce: bool = True) -> None:
        """Persist the job store off the event loop, coalescing concurrent saves."""
        if not self._store:
            return
        self._store_dirty = True
        target_gen = self._next_store_generation()
        if not coalesce:
            self._immediate_flush = True
            self._flush_now_event.set()
        loop = asyncio.get_running_loop()
        waiter: asyncio.Future[None] = loop.create_future()
        self._save_waiters.append((target_gen, waiter))
        if self._save_task is None or self._save_task.done():
            self._save_task = loop.create_task(self._drain_store_saves())
        try:
            await asyncio.shield(waiter)
        except asyncio.CancelledError:
            # Consume any later exception if this caller stops waiting.
            waiter.add_done_callback(lambda fut: None if fut.cancelled() else fut.exception())
            raise

    async def _drain_store_saves(self) -> None:
        try:
            while self._store is not None and (self._store_dirty or self._save_waiters):
                if not self._immediate_flush and self._store_dirty:
                    # Yield one turn so checks completing together enter one batch.
                    await asyncio.sleep(0)
                    if not self._immediate_flush and self._store_dirty and self._checks_executing:
                        self._flush_now_event.clear()
                        if not self._immediate_flush and self._store_dirty and self._checks_executing:
                            try:
                                await asyncio.wait_for(
                                    self._flush_now_event.wait(),
                                    timeout=self._SAVE_COALESCE_SECONDS,
                                )
                            except TimeoutError:
                                pass
                self._immediate_flush = False
                if not self._store_dirty:
                    remaining: list[tuple[int, asyncio.Future[None]]] = []
                    for req_gen, fut in self._save_waiters:
                        if req_gen <= self._store_written_generation:
                            if not fut.done():
                                fut.set_result(None)
                        else:
                            remaining.append((req_gen, fut))
                    self._save_waiters = remaining
                    if not remaining:
                        return
                gen = self._store_generation
                deleted_run_ids: list[str] = []
                pruned_jobs: dict[str, tuple[str, ...]] = {}
                try:
                    content = self._serialize_store(self._store)
                    deleted_run_ids, pruned_jobs = self._take_pending_run_prunes()

                    def _write_and_prune() -> None:
                        self._write_serialized(content, generation=gen)
                        if deleted_run_ids or pruned_jobs:
                            self._run_pending_prunes(deleted_run_ids, pruned_jobs)

                    await shield_and_drain(asyncio.to_thread(_write_and_prune))
                except asyncio.CancelledError:
                    if deleted_run_ids:
                        self._pending_deleted_run_ids = deleted_run_ids + self._pending_deleted_run_ids
                    for job_id, keep_ids in pruned_jobs.items():
                        self._pending_pruned_run_jobs.setdefault(job_id, keep_ids)
                    raise
                except Exception as exc:
                    if deleted_run_ids:
                        self._pending_deleted_run_ids = deleted_run_ids + self._pending_deleted_run_ids
                    for job_id, keep_ids in pruned_jobs.items():
                        self._pending_pruned_run_jobs.setdefault(job_id, keep_ids)
                    remaining = []
                    for req_gen, fut in self._save_waiters:
                        if req_gen <= gen:
                            if not fut.done():
                                fut.set_exception(exc)
                        else:
                            remaining.append((req_gen, fut))
                    self._save_waiters = remaining
                    if not remaining:
                        return
                else:
                    self._store_written_generation = max(self._store_written_generation, gen)
                    if self._store_written_generation >= self._store_generation:
                        self._store_dirty = False
                    remaining = []
                    for req_gen, fut in self._save_waiters:
                        if req_gen <= self._store_written_generation:
                            if not fut.done():
                                fut.set_result(None)
                        else:
                            remaining.append((req_gen, fut))
                    self._save_waiters = remaining
                    if not self._store_dirty and not self._save_waiters:
                        return
        except BaseException as exc:
            waiters, self._save_waiters = self._save_waiters, []
            for _req_gen, fut in waiters:
                if not fut.done():
                    if isinstance(exc, asyncio.CancelledError):
                        fut.cancel()
                    else:
                        fut.set_exception(exc)
            raise
        finally:
            if self._save_task is asyncio.current_task():
                self._save_task = None
            if self._save_waiters:
                waiters, self._save_waiters = self._save_waiters, []
                for _req_gen, fut in waiters:
                    if not fut.done():
                        fut.set_result(None)

    def _write_store(self, store: CronStore) -> None:
        gen = self._next_store_generation()
        self._write_serialized(self._serialize_store(store), generation=gen)

    @staticmethod
    def _atomic_write(path: Path, content: str) -> None:
        """Durably replace the job store without exposing a partial write."""
        atomic_write_text(path, content)

    def write_run_record(self, run_id: str, record: dict[str, Any]) -> None:
        """Write an internal audit record for one cron execution."""
        write_automation_run_record(self._run_records_dir, run_id, record)

    async def start(self) -> None:
        """Start the cron service."""
        self._running = True
        try:
            self._load_store()
        except _UnreadableStoreError:
            self._running = False
            raise
        self._recompute_next_runs()
        await self._save_store_async(coalesce=False)
        self._arm_timer()
        logger.info("Cron service started with {} jobs", len(self._store.jobs if self._store else []))

    def _stop_tasks(self) -> None:
        self._running = False
        self._immediate_flush = True
        self._flush_now_event.set()
        if self._timer_task:
            self._timer_task.cancel()
            self._timer_task = None
        for task in self._checks.values():
            task.cancel()

    def stop(self) -> None:
        """Stop the cron service and flush any pending dirty store snapshot."""
        self._stop_tasks()
        if self._store_dirty and self._store is not None:
            try:
                self._save_store()
            except Exception:
                logger.exception("Cron: failed to flush dirty store on stop ({})", self.store_path)

    async def aclose(self) -> None:
        """Stop scheduler-owned tasks before the agent closes its session store."""
        tasks = list(self._checks.values())
        if self._timer_task is not None:
            tasks.append(self._timer_task)
        self._stop_tasks()
        if tasks:
            _, pending = await asyncio.wait(tasks, timeout=5)
            if pending:
                logger.warning("Cron: {} tasks still stopping at shutdown", len(pending))
        save_task = self._save_task
        if save_task is not None and not save_task.done():
            _, pending_save = await asyncio.wait({save_task}, timeout=5)
            if pending_save:
                logger.warning("Cron: store save still finishing at shutdown")
        if self._store_dirty and self._store is not None:
            try:
                await self._save_store_async(coalesce=False)
            except Exception:
                logger.exception("Cron: failed to flush dirty store on shutdown ({})", self.store_path)

    def suspend_system_job(self, job_id: str) -> None:
        """Keep a retired system job on disk but inert for this gateway instance."""
        self._suspended_system_jobs.add(job_id)

    def is_running(self, job_id: str) -> bool:
        """Include reserved timer runs and manual runs, without persisting transient state."""
        return job_id in self._checks or job_id in self._inline_jobs

    def _can_run(self, job: CronJob) -> bool:
        return not self.is_running(job.id) and self._enabled(job)

    def _enabled(self, job: CronJob, *, force: bool = False) -> bool:
        if job.payload.kind == "system_event" and job.id in self._suspended_system_jobs:
            return False
        return job.enabled or force

    def _recompute_next_runs(self) -> None:
        if not self._store:
            return
        now = _now_ms()
        for job in self._store.jobs:
            if self._enforce_agent_binding(job):
                continue
            if self._can_run(job):
                job.state.next_run_at_ms = _resume_next_run(
                    job.schedule, job.state.next_run_at_ms, now
                )

    def _get_next_wake_ms(self) -> int | None:
        if not self._store:
            return None
        times = [j.state.next_run_at_ms for j in self._store.jobs
                 if self._can_run(j) and j.state.next_run_at_ms]
        return min(times) if times else None

    def _arm_timer(self) -> None:
        # Only system callbacks still belong to the tick. A store edit must
        # not cancel one while it is executing.
        if self._serial_executions:
            return
        if self._timer_task and self._timer_task is not asyncio.current_task():
            self._timer_task.cancel()

        if not self._running:
            return

        next_wake = self._get_next_wake_ms()
        if next_wake is None:
            delay_ms = self.max_sleep_ms
        else:
            delay_ms = min(self.max_sleep_ms, max(0, next_wake - _now_ms()))
        delay_s = delay_ms / 1000

        async def tick():
            await asyncio.sleep(delay_s)
            if self._running:
                await self._on_timer()

        self._timer_task = asyncio.create_task(tick())

    async def _on_timer(self) -> None:
        # Do not spin on an overdue timestamp or consume jobs while paused.
        # stop() cancels this waiter; an aborted maintenance wakes it normally.
        await self.admission.wait_until_open()
        with self.admission.activity():
            await self._run_timer()

    def run_now(self, job_id: str) -> bool:
        """Reserve a scheduler-owned run before acknowledging a run-now request."""
        self.admission.check()
        job = self.get_job(job_id)
        if job is None or not is_bound_cron_job(job) or not self._can_run(job):
            return False
        if self._store_dirty:
            self._save_store()
        self._start_check(job, immediate=True)
        return True

    def _start_check(self, job: CronJob, *, immediate: bool = False) -> None:
        async def run() -> None:
            executed = False
            try:
                async with self._check_slots:
                    # An edit can land between admission and acquiring a run slot.
                    if self.get_job(job.id) is not job or not job.enabled:
                        return
                    if not immediate and (not job.state.next_run_at_ms or job.state.next_run_at_ms > _now_ms()):
                        return
                    await self._execute_job(job)
                    executed = True
            finally:
                self._checks_executing.discard(job.id)
                if not self._checks_executing:
                    self._flush_now_event.set()
            if executed:
                await self._save_store_async()

        def finished(task: asyncio.Task[None]) -> None:
            unregister()
            self._checks_executing.discard(job.id)
            if not self._checks_executing:
                self._flush_now_event.set()
            del self._checks[job.id]
            if not task.cancelled() and (error := task.exception()) is not None:
                logger.opt(exception=error).error("Cron: failed to finish check {}", job.id)
            self._arm_timer()

        self._checks_executing.add(job.id)
        task = asyncio.create_task(run(), name=f"cron-check:{job.id}")
        self._checks[job.id] = task
        unregister = self.admission.register_pending_work(lambda: job.id in self._checks)
        task.add_done_callback(finished)

    async def _run_timer(self) -> None:
        reload_store = self._active_executions == 0
        self._serial_executions += 1
        try:
            # A prior tick may have completed external side effects but failed
            # to persist their advanced schedule.  Persist that exact snapshot
            # before reloading or executing anything else; otherwise the older
            # disk state can replay the same job.
            if self._store_dirty:
                await self._save_store_async(coalesce=False)
                return

            store = self._load_store(reload_during_execution=reload_store)

            now = _now_ms()
            due_jobs: list[CronJob] = []
            for job in store.jobs:
                if not self._can_run(job) or not job.state.next_run_at_ms or job.state.next_run_at_ms > now:
                    continue
                if job.payload.kind == "agent_turn":
                    self._start_check(job)
                else:
                    due_jobs.append(job)

            for candidate in due_jobs:
                # Earlier callbacks may delete, disable, or reschedule later jobs.
                job = self.get_job(candidate.id)
                if (
                    job is None
                    or not self._can_run(job)
                    or not job.state.next_run_at_ms
                    or job.state.next_run_at_ms > _now_ms()
                ):
                    continue
                self._inline_jobs.add(job.id)
                try:
                    await self._execute_job(job)
                finally:
                    self._inline_jobs.remove(job.id)

            if due_jobs:
                await self._save_store_async(coalesce=False)
        except Exception:
            logger.exception(
                "Cron: tick failed ({}); "
                "keeping in-memory state and retrying on next tick",
                self.store_path,
            )
        finally:
            self._serial_executions -= 1
            # Always re-arm the timer, even on unexpected failures, so a
            # single bad tick cannot silently stop all future jobs.
            self._arm_timer()

    async def _execute_job(self, job: CronJob) -> None:
        schedule = job.schedule
        start_ms = _now_ms()
        logger.info("Cron: executing job '{}' ({})", job.name, job.id)
        result: str | CronRunResult | None = None

        try:
            if self.on_job:
                result = await self.on_job(job)

            job.state.last_error = result.error if isinstance(result, CronRunResult) else None
            if job.state.last_error:
                job.state.last_status = "error"
                logger.warning("Cron: job '{}' failed: {}", job.name, job.state.last_error)
            else:
                job.state.last_status = "ok"
                logger.info("Cron: job '{}' completed", job.name)

        except CronJobSkippedError as e:
            job.state.last_status = "skipped"
            job.state.last_error = str(e) or None
            logger.warning("Cron: job '{}' skipped: {}", job.name, job.state.last_error or "")
        except asyncio.CancelledError as e:
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise
            job.state.last_status = "error"
            job.state.last_error = str(e) or e.__class__.__name__
            logger.exception("Cron: job '{}' was cancelled", job.name)
        except Exception as e:
            job.state.last_status = "error"
            job.state.last_error = str(e)
            logger.exception("Cron: job '{}' failed", job.name)

        end_ms = _now_ms()
        job.state.last_run_at_ms = start_ms
        job.updated_at_ms = end_ms

        job.state.run_history.append(CronRunRecord(
            run_at_ms=start_ms,
            status=job.state.last_status,
            duration_ms=end_ms - start_ms,
            error=job.state.last_error,
            run_id=result.run_id if isinstance(result, CronRunResult) else None,
            session_key=job.payload.session_key,
        ))
        evicted = (
            job.state.run_history[:-self._MAX_RUN_HISTORY]
            if len(job.state.run_history) > self._MAX_RUN_HISTORY
            else []
        )
        job.state.run_history = job.state.run_history[-self._MAX_RUN_HISTORY:]
        if job.payload.kind == "agent_turn":
            if job.id not in self._pruned_run_jobs or any(item.run_id is None for item in evicted):
                keep_ids = tuple(item.run_id for item in job.state.run_history if item.run_id)
                self._pending_pruned_run_jobs[job.id] = keep_ids
                if len(keep_ids) >= self._MAX_RUN_HISTORY:
                    self._pruned_run_jobs.add(job.id)
            elif evicted:
                self._pending_deleted_run_ids.extend(
                    item.run_id for item in evicted if item.run_id
                )

        # Completion belongs to the schedule that started this run.
        if job.schedule is not schedule:
            return

        if job.schedule.kind == "at":
            if job.delete_after_run:
                store = self._load_store()
                store.jobs = [item for item in store.jobs if item.id != job.id]
            else:
                job.enabled = False
                job.state.next_run_at_ms = None
        else:
            job.state.next_run_at_ms = _compute_next_run(job.schedule, _now_ms())

    def _append_action(
        self,
        action: Literal["add", "del", "update"],
        params: dict[str, Any],
    ) -> None:
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            with open(self._action_path, "a", encoding="utf-8") as f:
                f.write(json.dumps({"action": action, "params": params}, ensure_ascii=False) + "\n")


    def change_binding(
        self, job_id: str, *, revision: str, binding: CronBinding, message: str,
    ) -> CronJob:
        """Commit a reviewed move before it becomes visible to the scheduler.

        This is a live-owner operation. Reject while the scheduler owns any
        execution snapshot, including a turn waiting in a session inbox.
        No await separates validation, persistence, and publication.
        """
        if not self._running or self._active_executions or self._store_dirty:
            raise CronBindingError("busy", "automation scheduler is busy; try again when tasks finish")
        with self._lock:
            store = self._load_store()
            job = next((j for j in store.jobs if j.id == job_id), None)
            if job is None or not is_bound_cron_job(job):
                raise CronBindingError("unavailable", "automation has no movable chat")
            if binding_revision(job) != revision:
                raise CronBindingError("conflict", "automation changed; reopen it before changing the chat")
            if not message.strip():
                raise CronBindingError("empty", "automation message must not be empty")
            candidate = deepcopy(store)
            moved = next(j for j in candidate.jobs if j.id == job_id)
            for run in moved.state.run_history:
                if run.session_key is None:
                    run.session_key = job.payload.session_key
            moved.payload.session_key = binding.session_key
            moved.payload.origin_channel = binding.channel
            moved.payload.origin_chat_id = binding.chat_id
            moved.payload.origin_metadata = _persistable_origin_metadata(binding.metadata)
            moved.payload.binding_version += 1
            moved.payload.message = message
            moved.updated_at_ms = max(_now_ms(), job.updated_at_ms + 1)
            try:
                self._write_store(candidate)
            except OSError as write_error:
                # Directory fsync can fail after replace. Reconcile that exact
                # commit instead of claiming that the old binding survived.
                try:
                    saved = self._load_jobs()
                except _UnreadableStoreError as load_error:
                    raise write_error from load_error
                if saved != candidate:
                    raise
                logger.warning("Cron: binding saved, but directory sync failed for {}", job_id)
            self._store = candidate
            self._arm_timer()
            return moved

    def has_completed_import(self, key: str) -> bool:
        """The store receipt outlives edits and deletion of the imported job."""
        with self._lock:
            return key in self._load_store().completed_imports

    def import_job_once(
        self, key: str, job: CronJob | None, *, replace_system_job_id: str,
    ) -> bool:
        """Retire a system job and commit its optional replacement and receipt together."""
        if self._running or self._active_executions or self._store_dirty:
            raise RuntimeError("cron imports must finish before the scheduler starts")
        with self._lock:
            # Reload under the action lock: offline CLI edits can arrive while
            # the importer is preparing its destination session.
            store = self._load_store()
            if key in store.completed_imports:
                return False
            candidate = deepcopy(store)
            previous = next((j for j in candidate.jobs if j.id == replace_system_job_id
                             and j.payload.kind == "system_event"), None)
            if previous is not None:
                candidate.jobs.remove(previous)
            if job is not None:
                if any(j.id == job.id for j in candidate.jobs):
                    raise ValueError(f"cron import would overwrite job {job.id}")
                if not is_bound_cron_job(job):
                    raise ValueError("imported cron job must have a bound session")
                _validate_schedule_for_add(job.schedule)
                imported = deepcopy(job)
                if previous is not None:
                    imported.enabled = imported.enabled and previous.enabled
                    imported.state = previous.state
                    for run in imported.state.run_history:
                        run.session_key = run.session_key or previous.id
                imported.state.next_run_at_ms = (
                    _compute_next_run(imported.schedule, _now_ms()) if imported.enabled else None
                )
                candidate.jobs.append(imported)
            candidate.completed_imports.append(key)
            self._write_store(candidate)
            self._store = candidate
            if self._action_path.exists():
                self._action_path.write_text("", encoding="utf-8")
            return True

    def list_jobs(self, include_disabled: bool = False) -> list[CronJob]:
        """List all jobs."""
        store = self._load_store()
        jobs = store.jobs if include_disabled else [j for j in store.jobs if j.enabled]
        return sorted(jobs, key=lambda j: j.state.next_run_at_ms or float('inf'))

    def list_bound_cron_jobs_for_session(
        self,
        session_key: str,
        *,
        include_disabled: bool = True,
    ) -> list[CronJob]:
        """Return user-created bound cron jobs owned by *session_key*."""
        return [
            job
            for job in self.list_jobs(include_disabled=include_disabled)
            if is_bound_cron_job(job)
            and job.payload.session_key == session_key
        ]

    def add_job(
        self,
        name: str,
        schedule: CronSchedule,
        message: str,
        deliver: bool = False,
        channel: str | None = None,
        to: str | None = None,
        delete_after_run: bool = False,
        channel_meta: dict[str, Any] | None = None,
        session_key: str | None = None,
        origin_channel: str | None = None,
        origin_chat_id: str | None = None,
        origin_metadata: dict[str, Any] | None = None,
    ) -> CronJob:
        """Add a new job."""
        _validate_schedule_for_add(schedule)
        now = _now_ms()

        job = CronJob(
            id=str(uuid.uuid4())[:8],
            name=name,
            enabled=True,
            schedule=schedule,
            payload=CronPayload(
                kind="agent_turn",
                message=message,
                deliver=deliver,
                channel=channel,
                to=to,
                channel_meta=channel_meta or {},
                session_key=session_key,
                origin_channel=origin_channel,
                origin_chat_id=origin_chat_id,
                origin_metadata=origin_metadata or {},
            ),
            state=CronJobState(next_run_at_ms=_compute_next_run(schedule, now)),
            created_at_ms=now,
            updated_at_ms=now,
            delete_after_run=delete_after_run,
        )
        _normalize_agent_turn_job(job)
        self._enforce_agent_binding(job)
        if self._should_persist_store():
            store = self._load_store()
            store.jobs.append(job)
            self._save_store()
            self._arm_timer()
        else:
            self._append_action("add", asdict(job))

        logger.info("Cron: added job '{}' ({})", name, job.id)
        return job

    def register_system_job(self, job: CronJob) -> CronJob:
        """Register an internal system job (idempotent on restart)."""
        store = self._load_store()
        now = _now_ms()
        existing = next((j for j in store.jobs if j.id == job.id), None)
        persisted_ms = (
            existing.state.next_run_at_ms
            if existing is not None and existing.enabled and existing.schedule == job.schedule
            else None
        )
        job.state = CronJobState(next_run_at_ms=_resume_next_run(job.schedule, persisted_ms, now))
        job.created_at_ms = now
        job.updated_at_ms = now
        store.jobs = [j for j in store.jobs if j.id != job.id]
        store.jobs.append(job)
        self._save_store()
        self._arm_timer()
        logger.info("Cron: registered system job '{}' ({})", job.name, job.id)
        return job

    def remove_system_job(self, job_id: str) -> bool:
        """Remove a protected system job during startup reconciliation."""
        store = self._load_store()
        before = len(store.jobs)
        store.jobs = [j for j in store.jobs if j.id != job_id]
        removed = len(store.jobs) < before
        if removed:
            self._save_store()
            self._arm_timer()
            logger.info("Cron: removed system job {}", job_id)
        return removed

    def remove_job(self, job_id: str) -> Literal["removed", "protected", "not_found"]:
        """Remove a job by ID, unless it is a protected system job."""
        store = self._load_store()
        job = next((j for j in store.jobs if j.id == job_id), None)
        if job is None:
            return "not_found"
        if job.payload.kind == "system_event":
            logger.info("Cron: refused to remove protected system job {}", job_id)
            return "protected"

        before = len(store.jobs)
        store.jobs = [j for j in store.jobs if j.id != job_id]
        removed = len(store.jobs) < before

        if removed:
            if self._should_persist_store():
                self._save_store()
                self._arm_timer()
            else:
                self._append_action("del", {"job_id": job_id})
            logger.info("Cron: removed job {}", job_id)
            return "removed"

        return "not_found"

    def enable_job(self, job_id: str, enabled: bool = True) -> CronJob | None:
        """Enable or disable a job."""
        store = self._load_store()
        for job in store.jobs:
            if job.id == job_id:
                job.enabled = enabled
                job.updated_at_ms = _now_ms()
                self._enforce_agent_binding(job)
                if job.enabled:
                    job.state.next_run_at_ms = _compute_next_run(job.schedule, _now_ms())
                else:
                    job.state.next_run_at_ms = None
                if self._should_persist_store():
                    self._save_store()
                    self._arm_timer()
                else:
                    self._append_action("update", asdict(job))
                return job
        return None

    def update_job(
        self,
        job_id: str,
        *,
        name: str | None = None,
        schedule: CronSchedule | None = None,
        message: str | None = None,
        deliver: bool | None = None,
        channel: str | None | EllipsisType = ...,
        to: str | None | EllipsisType = ...,
        delete_after_run: bool | None = None,
    ) -> CronJob | Literal["not_found", "protected"]:
        """Update mutable fields of an existing job. System jobs cannot be updated.

        For ``channel`` and ``to``, pass an explicit value (including ``None``)
        to update; omit (sentinel ``...``) to leave unchanged.
        Preserve the next occurrence unless the schedule actually changes.
        """
        store = self._load_store()
        job = next((j for j in store.jobs if j.id == job_id), None)
        if job is None:
            return "not_found"
        if job.payload.kind == "system_event":
            return "protected"

        schedule_changed = schedule is not None and schedule != job.schedule
        if schedule is not None:
            _validate_schedule_for_add(schedule)
            if schedule_changed:
                job.schedule = replace(schedule)
        if name is not None:
            job.name = name
        if message is not None:
            job.payload.message = message
        if deliver is not None:
            job.payload.deliver = deliver
        if channel is not ...:
            job.payload.channel = channel
        if to is not ...:
            job.payload.to = to
        if delete_after_run is not None:
            job.delete_after_run = delete_after_run
        _normalize_agent_turn_job(job)
        self._enforce_agent_binding(job)

        job.updated_at_ms = _now_ms()
        if not job.enabled:
            job.state.next_run_at_ms = None
        elif schedule_changed:
            job.state.next_run_at_ms = _compute_next_run(job.schedule, _now_ms())

        if self._should_persist_store():
            self._save_store()
            self._arm_timer()
        else:
            self._append_action("update", asdict(job))

        logger.info("Cron: updated job '{}' ({})", job.name, job.id)
        return job

    def get_job(self, job_id: str) -> CronJob | None:
        """Get a job by ID."""
        store = self._load_store()
        return next((j for j in store.jobs if j.id == job_id), None)

    def status(self) -> dict[str, object]:
        """Get service status."""
        store = self._load_store()
        return {
            "enabled": self._running,
            "jobs": len(store.jobs),
            "next_wake_at_ms": self._get_next_wake_ms(),
        }
