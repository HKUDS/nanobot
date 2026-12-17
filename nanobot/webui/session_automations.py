from __future__ import annotations

from collections.abc import Callable
from functools import cache
from typing import Any, Protocol, cast

from nanobot.cron.binding import binding_revision
from nanobot.cron.session_turns import is_bound_cron_job
from nanobot.cron.types import CronJob
from nanobot.session.automation_spec import PendingAutomationLookup
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import (
    message_preview_text,
    metadata_title,
)
from nanobot.triggers.local_types import LocalTrigger
from nanobot.webui.session_identity import is_webui_session_key

AutomationJob = CronJob | LocalTrigger


def automation_session_key(job: AutomationJob) -> str | None:
    if isinstance(job, LocalTrigger):
        key, channel, chat_id = job.session_key, job.channel, job.chat_id
    else:
        key, channel, chat_id = job.payload.session_key, job.payload.origin_channel, job.payload.origin_chat_id
    return key or (f"{channel}:{chat_id}" if channel and chat_id else None)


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


def session_automation_jobs(
    cron_service: _CronServiceLike | None,
    session_key: str,
    *,
    local_trigger_store: _LocalTriggerStoreLike | None = None,
) -> list[AutomationJob]:
    """Return user automations attached to the WebUI session."""
    jobs: list[AutomationJob] = []
    if cron_service is not None:
        jobs.extend(
            cron_service.list_bound_cron_jobs_for_session(
                session_key,
                include_disabled=True,
            )
        )
    if local_trigger_store is not None:
        jobs.extend(
            local_trigger_store.list_for_session(
                session_key,
                include_disabled=True,
            )
        )
    return jobs


def session_automations_payload(
    cron_service: _CronServiceLike | None,
    session_key: str,
    *,
    local_trigger_store: _LocalTriggerStoreLike | None = None,
    session_manager: _SessionManagerLike | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None,
) -> dict[str, Any]:
    """Return user-created automation jobs attached to a WebUI session."""
    return {
        "jobs": serialize_automation_jobs(
            session_automation_jobs(
                cron_service,
                session_key,
                local_trigger_store=local_trigger_store,
            ),
            cron_service=cron_service,
            local_trigger_store=local_trigger_store,
            pending_automations_for_session=pending_automations_for_session,
            include_details=True,
            session_manager=session_manager,
        )
    }


def session_automation_counts(
    cron_service: _CronServiceLike | None,
    local_trigger_store: _LocalTriggerStoreLike | None,
) -> dict[str, int]:
    """Count the same bindings as session_automation_jobs, without reading transcripts."""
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


def all_automations_payload(
    cron_service: _CronServiceLike | None,
    *,
    local_trigger_store: _LocalTriggerStoreLike | None = None,
    session_manager: _SessionManagerLike | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None,
) -> dict[str, Any]:
    """Return all cron jobs visible to the WebUI automation manager."""
    jobs: list[AutomationJob] = []
    if cron_service is not None:
        jobs.extend(cron_service.list_jobs(include_disabled=True))
    if local_trigger_store is not None:
        jobs.extend(local_trigger_store.list_triggers(include_disabled=True))
    return {
        "jobs": serialize_automation_jobs(
            jobs,
            cron_service=cron_service,
            local_trigger_store=local_trigger_store,
            pending_automations_for_session=pending_automations_for_session,
            include_details=True,
            session_manager=session_manager,
        )
    }


def serialize_automation_jobs(
    jobs: list[AutomationJob],
    *,
    cron_service: _CronServiceLike | None = None,
    local_trigger_store: _LocalTriggerStoreLike | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None,
    include_details: bool = False,
    session_manager: _SessionManagerLike | None = None,
) -> list[dict[str, Any]]:
    # Share each session snapshot only within this response.
    pending_for = cache(pending_automations_for_session) if pending_automations_for_session else None
    rows: list[dict[str, Any]] = []
    for job in jobs:
        pending = False
        if pending_for is not None and (key := automation_session_key(job)):
            kind = "local_trigger" if isinstance(job, LocalTrigger) else "cron"
            pending = (kind, job.id) in pending_for(key)
        if isinstance(job, LocalTrigger):
            command = None
            if include_details:
                if local_trigger_store is None:
                    raise ValueError("Local trigger details require their store")
                command = local_trigger_store.command_for(job.id)
            rows.append(_serialize_trigger(job, command, pending=pending, session_manager=session_manager))
        else:
            pending = pending or (cron_service is not None and cron_service.is_running(job.id))
            rows.append(_serialize_cron_job(job, pending=pending, include_details=include_details,
                                            session_manager=session_manager))
    return rows


def _serialize_cron_job(
    job: CronJob,
    *,
    pending: bool,
    include_details: bool,
    session_manager: _SessionManagerLike | None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": job.id,
        "name": job.name,
        "enabled": job.enabled,
        "schedule": {
            "kind": job.schedule.kind,
            "at_ms": job.schedule.at_ms,
            "every_ms": job.schedule.every_ms,
            "expr": job.schedule.expr,
            "tz": job.schedule.tz,
        },
        "payload": {
            "message": job.payload.message,
        },
        "state": {
            "next_run_at_ms": job.state.next_run_at_ms,
            "last_status": job.state.last_status,
            "pending": pending,
        },
    }
    if not include_details:
        return payload

    payload["protected"] = job.payload.kind == "system_event"
    payload["delete_after_run"] = job.delete_after_run
    payload["created_at_ms"] = job.created_at_ms
    payload["updated_at_ms"] = job.updated_at_ms
    payload["payload"].update({"kind": job.payload.kind})
    run_history: list[dict[str, Any]] = []
    for record in job.state.run_history[-5:]:
        session_key = record.session_key or job.payload.session_key or ""
        run_history.append({
            "run_at_ms": record.run_at_ms,
            "status": record.status,
            "duration_ms": record.duration_ms,
            "error": record.error,
            "webui_session_key": session_key if is_webui_session_key(session_key) else None,
        })
    payload["state"].update(
        {
            "last_run_at_ms": job.state.last_run_at_ms,
            "last_error": job.state.last_error,
            "run_history": run_history,
        }
    )
    payload["origin"] = _origin_payload(job.payload.origin_channel, job.payload.origin_chat_id, session_manager)
    if is_bound_cron_job(job):
        payload["chat_binding_revision"] = binding_revision(job)
    return payload


def _serialize_trigger(
    trigger: LocalTrigger,
    command: str | None,
    *,
    pending: bool,
    session_manager: _SessionManagerLike | None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": trigger.id,
        "name": trigger.name,
        "enabled": trigger.enabled,
        "kind": "local_trigger",
        "schedule": {
            "kind": "local",
            "at_ms": None,
            "every_ms": None,
            "expr": None,
            "tz": None,
        },
        "payload": {
            "kind": "local_trigger",
            "message": trigger.last_message,
        },
        "state": {
            "next_run_at_ms": None,
            "last_status": trigger.last_status,
            "pending": pending,
        },
    }
    if command is None:
        return payload

    payload["payload"]["command"] = command
    payload["protected"] = False
    payload["delete_after_run"] = False
    payload["created_at_ms"] = trigger.created_at_ms
    payload["updated_at_ms"] = trigger.updated_at_ms
    payload["state"].update(
        {
            "last_run_at_ms": trigger.last_run_at_ms,
            "last_error": trigger.last_error,
            "run_history": [
                {
                    "run_at_ms": record.run_at_ms,
                    "status": record.status,
                    "duration_ms": 0,
                    "error": record.error,
                }
                for record in trigger.run_history[-5:]
            ],
        }
    )
    payload["origin"] = _origin_payload(trigger.channel, trigger.chat_id, session_manager, session_key=trigger.session_key)
    payload["trigger"] = {
        "id": trigger.id,
        "command": command,
    }
    return payload


def _origin_payload(
    channel: str | None,
    chat_id: str | None,
    session_manager: _SessionManagerLike | None,
    *,
    session_key: str | None = None,
) -> dict[str, Any] | None:
    if not channel or not chat_id:
        return None
    if channel != "websocket":
        return {"channel": channel, "title": "", "preview": ""}

    session_key = session_key or f"{channel}:{chat_id}"
    title = ""
    preview = ""
    if session_manager is not None:
        state: object = getattr(session_manager, "state", None)
        store: object = getattr(state, "_store", None) if state is not None else None
        raw_reader: object = getattr(store, "read_origin_summary", None)
        if callable(raw_reader):
            read_summary = cast(
                Callable[[str], tuple[dict[str, Any], str] | None],
                raw_reader,
            )
            summary = read_summary(session_key)
            if summary is not None:
                raw_metadata, raw_preview = summary
                title = metadata_title(raw_metadata)
                preview = raw_preview
        else:
            data = session_manager.read_session_file(session_key)
            if isinstance(data, dict):
                title = metadata_title(data.get("metadata"))
                preview = _session_preview(data.get("messages"))

    return {
        "session_key": session_key,
        "channel": channel,
        "chat_id": chat_id,
        "title": title,
        "preview": preview,
    }


def _session_preview(messages: Any) -> str:
    if not isinstance(messages, list):
        return ""
    fallback_preview = ""
    for message_value in cast(list[object], messages):
        if not isinstance(message_value, dict):
            continue
        message = cast(dict[str, Any], message_value)
        if is_hidden_history_message(message):
            continue
        text = message_preview_text(message)
        if not text:
            continue
        if message.get("role") == "user":
            return text
        if not fallback_preview and message.get("role") == "assistant":
            fallback_preview = text
    return fallback_preview
