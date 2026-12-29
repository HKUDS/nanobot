from __future__ import annotations

from collections.abc import Callable
from functools import cache
from typing import Any, Protocol, cast

from nanobot.cron.binding import binding_revision
from nanobot.cron.session_turns import is_bound_cron_job
from nanobot.cron.types import CronJob
from nanobot.session.automation_spec import PendingAutomationLookup
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import message_preview_text, metadata_title
from nanobot.triggers.local_types import LocalTrigger
from nanobot.webui.session_identity import is_webui_session_key

AutomationJob = CronJob | LocalTrigger

class _CronServiceLike(Protocol):
    def is_running(self, job_id: str) -> bool: ...

    def list_jobs(self, include_disabled: bool = False) -> list[CronJob]: ...

    def list_bound_cron_jobs_for_session(
        self,
        session_key: str,
        *,
        include_disabled: bool = True,
    ) -> list[CronJob]: ...

class _LocalTriggerStoreLike(Protocol):
    def command_for(self, trigger_id: str) -> str: ...

    def list_triggers(self, *, include_disabled: bool = False) -> list[LocalTrigger]: ...

    def list_for_session(
        self,
        session_key: str,
        *,
        include_disabled: bool = True,
    ) -> list[LocalTrigger]: ...

class _SessionManagerLike(Protocol):
    def read_session_file(self, key: str) -> dict[str, Any] | None: ...

def session_automation_jobs(cron_service: _CronServiceLike | None, session_key: str, *,
    local_trigger_store: _LocalTriggerStoreLike | None = None) -> list[AutomationJob]:
    jobs: list[AutomationJob] = []
    if cron_service is not None:
        jobs.extend(cron_service.list_bound_cron_jobs_for_session(session_key, include_disabled=True))
    if local_trigger_store is not None:
        jobs.extend(local_trigger_store.list_for_session(session_key, include_disabled=True))
    return jobs

def session_automations_payload(cron_service: _CronServiceLike | None, session_key: str, *,
    local_trigger_store: _LocalTriggerStoreLike | None = None, session_manager: _SessionManagerLike | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None) -> dict[str, Any]:
    return {"jobs": serialize_automation_jobs(session_automation_jobs(cron_service, session_key,
        local_trigger_store=local_trigger_store), cron_service=cron_service, local_trigger_store=local_trigger_store,
        pending_automations_for_session=pending_automations_for_session, include_details=True,
        session_manager=session_manager)}

def session_automation_counts(cron_service: _CronServiceLike | None,
    local_trigger_store: _LocalTriggerStoreLike | None) -> dict[str, int]:
    counts: dict[str, int] = {}
    if cron_service is not None:
        for job in cron_service.list_jobs(include_disabled=True):
            key = job.payload.session_key
            if key and is_webui_session_key(key) and is_bound_cron_job(job):
                counts[key] = counts.get(key, 0) + 1
    if local_trigger_store is not None:
        for trigger in local_trigger_store.list_triggers(include_disabled=True):
            if is_webui_session_key(trigger.session_key):
                counts[trigger.session_key] = counts.get(trigger.session_key, 0) + 1
    return counts

def all_automations_payload(cron_service: _CronServiceLike | None, *,
    local_trigger_store: _LocalTriggerStoreLike | None = None, session_manager: _SessionManagerLike | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None) -> dict[str, Any]:
    jobs: list[AutomationJob] = []
    if cron_service is not None:
        jobs.extend(cron_service.list_jobs(include_disabled=True))
    if local_trigger_store is not None:
        jobs.extend(local_trigger_store.list_triggers(include_disabled=True))
    return {"jobs": serialize_automation_jobs(jobs, cron_service=cron_service,
        local_trigger_store=local_trigger_store, pending_automations_for_session=pending_automations_for_session,
        include_details=True, session_manager=session_manager)}

def serialize_automation_jobs(jobs: list[AutomationJob], *, cron_service: _CronServiceLike | None = None,
    local_trigger_store: _LocalTriggerStoreLike | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None, include_details: bool = False,
    session_manager: _SessionManagerLike | None = None) -> list[dict[str, Any]]:
    pending_for = cache(pending_automations_for_session) if pending_automations_for_session else None
    rows: list[dict[str, Any]] = []
    for job in jobs:
        if isinstance(job, LocalTrigger):
            pending = pending_for is not None and ("local_trigger", job.id) in pending_for(job.session_key)
            if include_details and local_trigger_store is None:
                raise ValueError("Local trigger details require their store")
            command = local_trigger_store.command_for(job.id) if include_details and local_trigger_store else None
            row: dict[str, Any] = {"id": job.id, "name": job.name, "enabled": job.enabled, "kind": "local_trigger",
                "schedule": {"kind": "local", "at_ms": None, "every_ms": None, "expr": None, "tz": None},
                "payload": {"kind": "local_trigger", "message": job.last_message},
                "state": {"next_run_at_ms": None, "last_status": job.last_status, "pending": pending}}
            if command is not None:
                row["payload"]["command"] = command
                row["state"].update(last_run_at_ms=job.last_run_at_ms, last_error=job.last_error, run_history=[
                    {"run_at_ms": r.run_at_ms, "status": r.status, "duration_ms": 0, "error": r.error}
                    for r in job.run_history[-5:]])
                row.update(protected=False, delete_after_run=False, created_at_ms=job.created_at_ms,
                    updated_at_ms=job.updated_at_ms, trigger={"id": job.id, "command": command},
                    origin=_origin_payload(job.channel, job.chat_id, session_manager, session_key=job.session_key))
        else:
            pending = cron_service is not None and cron_service.is_running(job.id)
            row = {"id": job.id, "name": job.name, "enabled": job.enabled, "schedule": {
                "kind": job.schedule.kind, "at_ms": job.schedule.at_ms, "every_ms": job.schedule.every_ms,
                "expr": job.schedule.expr, "tz": job.schedule.tz}, "payload": {"message": job.payload.message},
                "state": {"next_run_at_ms": job.state.next_run_at_ms, "last_status": job.state.last_status,
                "pending": pending}}
            if include_details:
                row["payload"]["kind"] = job.payload.kind
                row["state"].update(last_run_at_ms=job.state.last_run_at_ms, last_error=job.state.last_error,
                    run_history=[{"run_at_ms": r.run_at_ms, "status": r.status, "duration_ms": r.duration_ms,
                        "error": r.error, "webui_session_key": sk if is_webui_session_key(sk) else None}
                        for r in job.state.run_history[-5:] for sk in (r.session_key or job.payload.session_key or "",)])
                row.update(protected=job.payload.kind == "system_event", delete_after_run=job.delete_after_run,
                    created_at_ms=job.created_at_ms, updated_at_ms=job.updated_at_ms,
                    origin=_origin_payload(job.payload.origin_channel, job.payload.origin_chat_id, session_manager))
                if is_bound_cron_job(job):
                    row["chat_binding_revision"] = binding_revision(job)
        rows.append(row)
    return rows

def _origin_payload(channel: str | None, chat_id: str | None, session_manager: _SessionManagerLike | None,
    *, session_key: str | None = None) -> dict[str, Any] | None:
    if not channel or not chat_id:
        return None
    if channel != "websocket":
        return {"channel": channel, "title": "", "preview": ""}
    session_key = session_key or f"{channel}:{chat_id}"
    title = preview = ""
    if session_manager is not None:
        raw_reader: object = getattr(getattr(getattr(session_manager, "state", None), "_store", None),
            "read_origin_summary", None)
        if callable(raw_reader):
            if (summary := cast(Callable[[str], tuple[dict[str, Any], str] | None], raw_reader)(session_key)) is not None:
                title, preview = metadata_title(summary[0]), summary[1]
        elif isinstance((data := session_manager.read_session_file(session_key)), dict):
            title = metadata_title(data.get("metadata"))
            if isinstance((messages := data.get("messages")), list):
                for raw_msg in cast(list[object], messages):
                    if (isinstance(raw_msg, dict) and not is_hidden_history_message(msg := cast(dict[str, Any], raw_msg))
                            and (text := message_preview_text(msg))):
                        if msg.get("role") == "user":
                            preview = text
                            break
                        if not preview and msg.get("role") == "assistant":
                            preview = text
    return {"session_key": session_key, "channel": channel, "chat_id": chat_id, "title": title, "preview": preview}
