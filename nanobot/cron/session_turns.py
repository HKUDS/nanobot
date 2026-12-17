from __future__ import annotations

from nanobot.cron.types import CronJob


def is_bound_cron_job(job: CronJob) -> bool:
    """True for session-bound cron jobs with complete delivery context."""
    payload = job.payload
    return (
        payload.kind == "agent_turn"
        and bool(payload.session_key and payload.origin_channel and payload.origin_chat_id)
        and not (payload.deliver or payload.channel or payload.to or payload.channel_meta)
    )
