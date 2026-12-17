from __future__ import annotations

from typing import Any, Mapping

from nanobot.bus.delivery import CRON_REPORT_META, is_scheduled_result
from nanobot.cron.types import CronJob
from nanobot.session.automation_spec import (
    AutomationTurnSpec,
    automation_trigger,
)

CRON_TRIGGER_META = "_cron_trigger"
CRON_DEFER_UNTIL_IDLE_META = "_cron_defer_until_session_idle"
CRON_HISTORY_META = "_cron_turn"


def _cron_history_text(trigger: Mapping[str, Any]) -> str | None:
    persist_content = trigger.get("persist_content")
    return (
        persist_content
        if isinstance(persist_content, str) and persist_content.strip()
        else None
    )


CRON_AUTOMATION_SPEC = AutomationTurnSpec(
    kind="cron",
    trigger_meta_key=CRON_TRIGGER_META,
    definition_id_field="job_id",
    run_id_field="run_id",
    defer_flag=CRON_DEFER_UNTIL_IDLE_META,
    legacy_history_meta_key=CRON_HISTORY_META,
    history_fields={
        "cron_job_id": "job_id",
        "cron_job_name": "job_name",
        "cron_run_id": "run_id",
        "cron_prompt_ref": "prompt_ref",
    },
    text_builder=_cron_history_text,
)


def is_cron_turn(metadata: Mapping[str, Any] | None) -> bool:
    if metadata and (metadata.get(CRON_REPORT_META) is True or is_scheduled_result(metadata)):
        return True
    return automation_trigger(metadata, CRON_AUTOMATION_SPEC) is not None


def is_bound_cron_job(job: CronJob) -> bool:
    """True for session-bound cron jobs with complete delivery context."""
    payload = job.payload
    if (
        payload.kind != "agent_turn"
        or not payload.session_key
        or not payload.origin_channel
        or not payload.origin_chat_id
    ):
        return False
    return not (
        payload.deliver
        or payload.channel
        or payload.to
        or payload.channel_meta
    )
