from __future__ import annotations

import asyncio
import time
from bisect import bisect_right
from collections.abc import Callable
from datetime import date, datetime, timedelta
from math import prod
from typing import TYPE_CHECKING, Any, cast
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from croniter import CroniterBadDateError, croniter
from loguru import logger
from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.cron.binding import CronBindingError, binding_revision
from nanobot.cron.service import cron_iterator, cron_timezone
from nanobot.cron.session_turns import is_bound_cron_job
from nanobot.cron.types import CronJob, CronSchedule
from nanobot.triggers.local_types import LocalTrigger
from nanobot.webui.automation_chats import AutomationChat, automation_chats
from nanobot.webui.automation_results import cron_run_response, trigger_run_response
from nanobot.webui.http_utils import combined_list_header as _combined_list_header
from nanobot.webui.http_utils import http_error as _http_error
from nanobot.webui.http_utils import http_json_response as _http_json_response
from nanobot.webui.http_utils import parse_query as _parse_query
from nanobot.webui.http_utils import query_first as _query_first
from nanobot.webui.mutation import MutationResult
from nanobot.webui.session_automations import (
    all_automations_payload,
    session_automation_counts,
    session_automation_jobs,
    session_automations_payload,
)
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.settings_contracts import query_first as _mutation_text

if TYPE_CHECKING:
    from nanobot.cron.service import CronService
    from nanobot.session.automation_spec import PendingAutomationLookup
    from nanobot.session.manager import SessionManager
    from nanobot.triggers.local_store import LocalTriggerStore
    from nanobot.webui.workspaces import WebUIWorkspaceController


class WebUIAutomationRoutes:
    def __init__(
        self,
        *,
        session_manager: SessionManager | None,
        workspaces: WebUIWorkspaceController,
        cron_service: CronService | None,
        local_trigger_store: LocalTriggerStore | None,
        pending_automations_for_session: PendingAutomationLookup | None,
        channel_runtime_status: Callable[[], dict[str, Any]] | None,
        log: Any = logger,
    ) -> None:
        self.session_manager = session_manager
        self.workspaces = workspaces
        self.cron_service = cron_service
        self.local_trigger_store = local_trigger_store
        self.pending_automations_for_session = pending_automations_for_session
        self.channel_runtime_status = channel_runtime_status
        self._log = log

    async def dispatch_read(
        self, request: WsRequest, path: str, authorize: Callable[[WsRequest], bool],
    ) -> Response | None:
        if path not in {
            "/api/webui/automations", "/api/webui/automations/counts",
            "/api/webui/automations/result", "/api/webui/automations/chats",
            "/api/webui/automations/calendar",
        }:
            return None
        if not authorize(request):
            return _http_error(401, "Unauthorized")
        if path == "/api/webui/automations/counts":
            counts = session_automation_counts(self.cron_service, self.local_trigger_store)
            return _http_json_response({"counts": counts})
        if path == "/api/webui/automations/result":
            return await self._handle_webui_automation_result(request)
        if path == "/api/webui/automations/chats":
            return await self._handle_webui_automation_chats(request)
        if path == "/api/webui/automations/calendar":
            query = _parse_query(request.path)
            try:
                start = date.fromisoformat(_query_first(query, "start") or "")
                days = int(_query_first(query, "days") or "")
                zone = ZoneInfo(_query_first(query, "tz") or "")
                if not 1 <= days <= 42:
                    raise ValueError
                first = datetime.combine(start, datetime.min.time(), zone)
                midnights = [int((first + timedelta(days=i)).timestamp() * 1000) for i in range(days + 1)]
            except (ValueError, OverflowError, ZoneInfoNotFoundError):
                return _http_error(400, "invalid calendar window")
            payload = await asyncio.to_thread(self._calendar_estimates, midnights)
        else:
            payload = await asyncio.to_thread(self._automations_payload)
        return _http_json_response(
            payload,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    def session_payload(self, key: str) -> dict[str, Any]:
        return session_automations_payload(
            self.cron_service,
            key,
            local_trigger_store=self.local_trigger_store,
            session_manager=self.session_manager,
            pending_automations_for_session=self.pending_automations_for_session,
        )

    def session_jobs(self, key: str) -> list[CronJob | LocalTrigger]:
        return session_automation_jobs(self.cron_service, key, local_trigger_store=self.local_trigger_store)

    async def remove_session_jobs(self, jobs: list[CronJob | LocalTrigger]) -> None:
        for job in jobs:
            if isinstance(job, LocalTrigger):
                if self.local_trigger_store is not None:
                    await asyncio.to_thread(self.local_trigger_store.delete, job.id)
            elif self.cron_service is not None:
                self.cron_service.remove_job(job.id)

    def _calendar_estimates(self, midnights: list[int]) -> dict[str, list[int]]:
        estimates: dict[str, list[int]] = {}
        if self.cron_service is None:
            return estimates
        for job in self.cron_service.list_jobs():
            if job.delete_after_run or job.payload.kind == "system_event":
                continue
            try:
                runs = _project_runs(job, midnights)
            except (ValueError, ZoneInfoNotFoundError, OverflowError):
                # An unreadable legacy schedule must not hide other jobs.
                continue
            if runs:
                estimates[job.id] = runs
        return estimates

    def _automations_payload(self) -> dict[str, Any]:
        return all_automations_payload(
            self.cron_service,
            local_trigger_store=self.local_trigger_store,
            session_manager=self.session_manager,
            pending_automations_for_session=self.pending_automations_for_session,
        )

    async def _automation_chats(self, job: CronJob) -> list[AutomationChat]:
        if self.session_manager is None:
            return []
        return await automation_chats(
            job, self.session_manager, self.workspaces,
            self.channel_runtime_status() if self.channel_runtime_status else {},
        )

    async def _handle_webui_automation_chats(self, request: WsRequest) -> Response:
        job_id = _query_first(_parse_query(request.path), "id") or ""
        job = self.cron_service.get_job(job_id) if self.cron_service else None
        if job is None or not is_bound_cron_job(job):
            return _http_error(404, "automation has no movable chat")
        chats = await self._automation_chats(job)
        current = next((chat for chat in chats
                        if chat.binding.session_key == job.payload.session_key), None)
        return _http_json_response({
            "revision": binding_revision(job),
            "current": current.public_payload() if current else None,
            "chats": [chat.public_payload() for chat in chats],
        })

    async def _handle_webui_automation_result(self, request: WsRequest) -> Response:
        query = _parse_query(request.path)
        job_id = (_query_first(query, "id") or "").strip()
        try:
            run_at_ms = int(_query_first(query, "run_at_ms") or "")
        except ValueError:
            return _http_error(400, "invalid run timestamp")
        if not job_id or run_at_ms < 0:
            return _http_error(400, "invalid automation run")
        kind = _query_first(query, "kind") or "cron"
        try:
            if kind == "local_trigger":
                trigger = self.local_trigger_store.get(job_id) if self.local_trigger_store else None
                if trigger is None or self.local_trigger_store is None:
                    return _http_error(404, "automation not found")
                deliveries = [item for item in trigger.run_history if item.run_at_ms == run_at_ms]
                if len(deliveries) != 1:
                    return _http_error(404, "run not found")
                response = await asyncio.to_thread(
                    trigger_run_response, self.local_trigger_store.runs_dir, trigger, deliveries[0],
                )
            elif kind == "cron":
                job = self.cron_service.get_job(job_id) if self.cron_service else None
                if job is None or self.cron_service is None:
                    return _http_error(404, "automation not found")
                if job.payload.kind == "system_event":
                    return _http_error(403, "system automation is protected")
                runs = [item for item in job.state.run_history if item.run_at_ms == run_at_ms]
                if len(runs) != 1:
                    return _http_error(404, "run not found")
                response = await asyncio.to_thread(
                    cron_run_response, self.cron_service.store_path.parent / "runs", job, runs[0],
                )
            else:
                return _http_error(400, "invalid automation kind")
        except OSError:
            self._log.exception("Could not read automation run result")
            return _http_error(500, "Could not read run result")
        return _http_json_response({"response": response})

    async def mutate(
        self,
        params: MutationParams,
        action: str,
    ) -> MutationResult:
        if self.cron_service is None and self.local_trigger_store is None:
            return MutationResult.failure(503, "automation service unavailable")

        job_id = (_mutation_text(params, "id") or _mutation_text(params, "job_id") or "").strip()
        if not job_id:
            return MutationResult.failure(400, "missing automation id")
        trigger = self.local_trigger_store.get(job_id) if self.local_trigger_store else None
        if trigger is not None:
            return self._handle_local_trigger_action(params, action, trigger)

        if self.cron_service is None:
            return MutationResult.failure(404, "automation not found")
        job = self.cron_service.get_job(job_id)
        if job is None:
            return MutationResult.failure(404, "automation not found")
        if job.payload.kind == "system_event":
            return MutationResult.failure(403, "system automation is protected")
        if action in {"enable", "run"} and not is_bound_cron_job(job):
            return MutationResult.failure(409, "automation has no linked chat")

        if action in {"enable", "disable"}:
            if self.cron_service.enable_job(job_id, enabled=action == "enable") is None:
                return MutationResult.failure(404, "automation not found")
        elif action == "delete":
            result = self.cron_service.remove_job(job_id)
            if result == "not_found":
                return MutationResult.failure(404, "automation not found")
            if result == "protected":
                return MutationResult.failure(403, "system automation is protected")
        elif action == "run":
            if not job.enabled:
                return MutationResult.failure(409, "automation is disabled")
            if not self.cron_service.run_now(job_id):
                return MutationResult.failure(409, "automation is already running")
        elif action == "change-chat":
            values = _automation_values(params.values)
            if (not isinstance(values, dict)
                    or set(values) != {"target_id", "revision", "message"}
                    or not all(isinstance(v, str) for v in values.values())):
                return MutationResult.failure(400, "invalid automation chat payload")
            if self.cron_service.is_running(job.id):
                return MutationResult.failure(409, "automation_chat_busy")
            target = next((chat for chat in await self._automation_chats(job)
                           if chat.id == values["target_id"]), None)
            if target is None or not target.available:
                return MutationResult.failure(409, "automation_chat_unavailable")
            if target.binding.session_key == job.payload.session_key:
                return MutationResult.failure(400, "choose a different chat")
            try:
                self.cron_service.change_binding(
                    job_id, revision=values["revision"], binding=target.binding,
                    message=values["message"],
                )
            except CronBindingError as exc:
                return MutationResult.failure(409, f"automation_chat_{exc.reason}")
            except OSError:
                logger.exception("WebUI automation chat save failed")
                return MutationResult.failure(500, "could not save the chat; try again")
        elif action == "update":
            values = _automation_values(params.values)
            if values is None:
                return MutationResult.failure(400, "invalid automation update payload")
            parsed = _parse_automation_update(values, current_job=job)
            if isinstance(parsed, str):
                return MutationResult.failure(400, parsed)
            try:
                result = self.cron_service.update_job(job_id, **parsed)
            except ValueError as exc:
                return MutationResult.failure(400, str(exc))
            if result == "not_found":
                return MutationResult.failure(404, "automation not found")
            if result == "protected":
                return MutationResult.failure(403, "system automation is protected")
        else:
            return MutationResult.failure(404, "unknown automation action")

        return MutationResult.success(self._automations_payload())

    def _handle_local_trigger_action(
        self,
        params: MutationParams,
        action: str,
        trigger: LocalTrigger,
    ) -> MutationResult:
        if self.local_trigger_store is None:
            return MutationResult.failure(503, "trigger service unavailable")
        if action in {"enable", "disable"}:
            if self.local_trigger_store.enable(trigger.id, enabled=action == "enable") is None:
                return MutationResult.failure(404, "automation not found")
        elif action == "delete":
            if not self.local_trigger_store.delete(trigger.id):
                return MutationResult.failure(404, "automation not found")
        elif action == "run":
            return MutationResult.failure(409, "local trigger requires a CLI message")
        elif action == "update":
            values = _automation_values(params.values)
            if values is None:
                return MutationResult.failure(400, "invalid automation update payload")
            parsed = _parse_local_trigger_update(values)
            if isinstance(parsed, str):
                return MutationResult.failure(400, parsed)
            if parsed:
                if self.local_trigger_store.update(trigger.id, **parsed) is None:
                    return MutationResult.failure(404, "automation not found")
        else:
            return MutationResult.failure(404, "unknown automation action")

        return MutationResult.success(self._automations_payload())


def _project_runs(job: CronJob, midnights: list[int]) -> list[int]:
    """Estimate runs strictly after the scheduler's planned run, never rearming the job."""
    schedule = job.schedule
    planned = job.state.next_run_at_ms
    floor = planned if planned is not None else max(int(time.time() * 1000), job.state.last_run_at_ms or 0)
    after = max(floor, midnights[0] - 1)
    if after >= midnights[-1]:
        return []

    if schedule.kind == "cron":
        cron = cron_iterator(schedule, after, max_years=1)
        # Count croniter's expanded minutes, hours and optional seconds, not calendar fields.
        clock = cron.expanded[:2] + cron.expanded[5:6]
        collapse = any("*" in field for field in clock) or prod(map(len, clock)) > 3

        def next_run(ms: int) -> int:
            return int(cron.get_next(start_time=ms / 1000) * 1000)

    elif schedule.kind == "every" and planned is not None:
        interval = schedule.every_ms
        if interval is None or interval < 1000:
            return []
        collapse = interval < 86_400_000

        def next_run(ms: int) -> int:
            return planned + ((ms - planned) // interval + 1) * interval

    else:
        return []

    # Jump over dense days, including the one already represented by Planned.
    if collapse and planned is not None and planned >= midnights[0]:
        after = midnights[bisect_right(midnights, planned)] - 1
    runs: list[int] = []
    for _ in range(3 * len(midnights)):
        if after >= midnights[-1] - 1:
            break
        try:
            run = next_run(after)
        except CroniterBadDateError:
            # No more matches within the bounded search (e.g. after Feb 29).
            break
        if run <= after or run >= midnights[-1]:
            break
        runs.append(run)
        after = midnights[bisect_right(midnights, run)] - 1 if collapse else run
    return runs


def _automation_values(payload: dict[str, Any]) -> dict[str, Any] | None:
    if "values" not in payload:
        return {}
    values = payload.get("values")
    return cast(dict[str, Any], values) if isinstance(values, dict) else None


def _text_updates(values: dict[str, Any], *fields: str) -> dict[str, Any] | str:
    update: dict[str, Any] = {}
    for field in fields:
        if field not in values:
            continue
        raw = values[field]
        if not isinstance(raw, str):
            return f"{field} must be a string"
        text = raw.strip()
        if not text:
            return f"{field} cannot be empty"
        update[field] = text
    return update


def _parse_automation_update(
    values: dict[str, Any],
    *,
    current_job: CronJob,
) -> dict[str, Any] | str:
    update = _text_updates(values, "name", "message")
    if isinstance(update, str):
        return update
    if "schedule" in values:
        raw_schedule = values.get("schedule")
        if not isinstance(raw_schedule, dict):
            return "schedule must be an object"
        parsed_schedule = _parse_automation_schedule(cast(dict[str, Any], raw_schedule))
        if isinstance(parsed_schedule, str):
            return parsed_schedule
        if _schedule_matches_job(parsed_schedule, current_job):
            return update
        schedule_error = _validate_automation_schedule(parsed_schedule)
        if schedule_error:
            return schedule_error
        update["schedule"] = parsed_schedule
        update["delete_after_run"] = parsed_schedule.kind == "at"
    return update


def _parse_local_trigger_update(values: dict[str, Any]) -> dict[str, Any] | str:
    update = _text_updates(values, "name")
    if isinstance(update, str):
        return update
    if "message" in values or "schedule" in values:
        return "local trigger updates only support name"
    return update


def _parse_automation_schedule(values: dict[str, Any]) -> CronSchedule | str:
    raw_kind = values.get("kind")
    if not isinstance(raw_kind, str):
        return "schedule kind must be a string"
    kind = raw_kind.strip()
    if kind == "every":
        every_ms = _positive_int(values.get("every_ms"))
        if every_ms is None:
            return "every schedule requires positive every_ms"
        return CronSchedule(kind="every", every_ms=every_ms)
    if kind == "cron":
        raw_expr = values.get("expr")
        if not isinstance(raw_expr, str):
            return "cron schedule requires expr"
        expr = raw_expr.strip()
        if not expr:
            return "cron schedule requires expr"
        raw_tz = values.get("tz")
        if raw_tz is not None and not isinstance(raw_tz, str):
            return "cron schedule timezone must be a string"
        tz = raw_tz.strip() if isinstance(raw_tz, str) else ""
        return CronSchedule(kind="cron", expr=expr, tz=tz or None)
    if kind == "at":
        at_ms = _positive_int(values.get("at_ms"))
        if at_ms is None:
            return "one-time schedule requires positive at_ms"
        return CronSchedule(kind="at", at_ms=at_ms)
    return "unknown schedule kind"


def _schedule_matches_job(schedule: CronSchedule, job: CronJob) -> bool:
    current = job.schedule
    if schedule.kind != current.kind:
        return False
    if schedule.kind == "at":
        return schedule.at_ms == current.at_ms
    if schedule.kind == "every":
        return schedule.every_ms == current.every_ms
    return schedule.expr == current.expr and schedule.tz == (current.tz or None)


def _validate_automation_schedule(schedule: CronSchedule) -> str | None:
    if schedule.kind == "at":
        if not schedule.at_ms or schedule.at_ms <= int(time.time() * 1000):
            return "one-time schedule must be in the future"
        return None
    if schedule.kind != "cron":
        return None

    try:
        tz = cron_timezone(schedule.tz)
    except (ZoneInfoNotFoundError, ValueError):
        return "cron schedule timezone is invalid"
    try:
        croniter(cast(str, schedule.expr), datetime.now(tz=tz)).get_next(datetime)
    except ValueError:
        return "cron schedule is invalid"
    return None


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value > 0 else None
