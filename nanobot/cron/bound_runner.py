from __future__ import annotations

import asyncio
import hashlib
import time
import uuid
from typing import Any, Protocol

from nanobot.agent.automation_turns import AutomationTurnError
from nanobot.agent.subagent import SubagentControlError, SubagentService
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.channels.notification_routes import TurnRoute, notification_metadata
from nanobot.cron.session_delivery import origin_delivery_context
from nanobot.cron.session_turns import CRON_DEFER_UNTIL_IDLE_META, CRON_TRIGGER_META
from nanobot.cron.types import CronJob, CronRunResult
from nanobot.cron.webui_metadata import cron_proactive_delivery_metadata
from nanobot.utils.prompt_templates import render_template


class BoundCronAgent(Protocol):
    @property
    def subagents(self) -> SubagentService: ...

    async def submit_automation_turn(self, msg: InboundMessage) -> OutboundMessage | None:
        ...


class CronRunRecorder(Protocol):
    def write_run_record(self, run_id: str, record: dict[str, Any]) -> None:
        ...


def _cron_prompt_ref(prompt: str, *, background: bool) -> dict[str, Any]:
    return {
        "id": "cron.agent_turn.check" if background else "cron.agent_turn.reminder",
        "version": 1,
        "sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
    }


def _bound_session_delivery_context(
    job: CronJob,
    *,
    turn_seed: str,
    source_label: str | None,
) -> tuple[str, str, dict[str, Any]]:
    channel, chat_id, metadata = origin_delivery_context(job)

    if channel == "websocket":
        metadata["webui"] = True
        metadata.update(
            cron_proactive_delivery_metadata(
                "websocket",
                metadata,
                turn_seed=turn_seed,
                source_label=source_label,
            )
        )
    else:
        # External scheduled results need one recoverable final message, not a
        # transient stream whose completion marker cannot be replayed safely.
        metadata.pop("_wants_stream", None)

    return channel, chat_id, metadata


async def run_bound_cron_job(
    job: CronJob,
    *,
    agent: BoundCronAgent,
    cron: CronRunRecorder,
) -> CronRunResult:
    """Record the work of this run, independently of any later parent reply."""
    session_key = job.payload.session_key
    if not session_key:
        raise ValueError(f"cron job {job.id} is missing payload.session_key")

    prompt = render_template(
        "agent/cron_check.md" if job.payload.background else "agent/cron_reminder.md",
        strip=True,
        message=job.payload.message,
    )
    prompt_ref = _cron_prompt_ref(prompt, background=job.payload.background)
    run_id = f"{job.id}:{int(time.time() * 1000)}:{uuid.uuid4().hex[:8]}"
    run_record_base: dict[str, Any] = {
        "job_id": job.id,
        "job_name": job.name,
        "session_key": session_key,
        "prompt_ref": prompt_ref,
        "prompt_vars": {"message": job.payload.message},
        "rendered_prompt": prompt,
    }

    cron.write_run_record(
        run_id,
        {
            **run_record_base,
            "status": "queued",
        },
    )

    try:
        if job.payload.background:
            channel, chat_id, origin = origin_delivery_context(job)
            metadata = notification_metadata(channel, origin)
            metadata[DELIVERY_RUN_META] = run_id
            check = await agent.subagents.run_background_check(
                prompt, parent_key=session_key, route=TurnRoute(channel, chat_id, metadata),
            )
            run_record_base["check_session_key"] = check.session_key
            response = check.content
        else:
            channel, chat_id, metadata = _bound_session_delivery_context(
                job, turn_seed=f"cron:{job.id}", source_label=job.name,
            )
            metadata[DELIVERY_RUN_META] = run_id
            metadata[CRON_TRIGGER_META] = {
                "job_id": job.id,
                "job_name": job.name,
                "run_id": run_id,
                "prompt_ref": prompt_ref,
                "persist_content": f"Scheduled cron job triggered: {job.name}\n\n{job.payload.message}",
            }
            metadata[CRON_DEFER_UNTIL_IDLE_META] = True
            resp = await agent.submit_automation_turn(InboundMessage(
                channel=channel,
                sender_id="cron",
                chat_id=chat_id,
                content=prompt,
                metadata=metadata,
                session_key_override=session_key,
            ))
            response = resp.content if resp else ""
    except (Exception, asyncio.CancelledError) as exc:
        error_text = str(exc) or exc.__class__.__name__
        cron.write_run_record(
            run_id,
            {
                **run_record_base,
                "status": "error",
                "error": error_text,
            },
        )
        if isinstance(exc, (AutomationTurnError, SubagentControlError)):
            return CronRunResult(run_id=run_id, response="", error=error_text)
        raise
    cron.write_run_record(
        run_id,
        {
            **run_record_base,
            "status": "ok",
            "response": response,
        },
    )
    return CronRunResult(run_id=run_id, response=response)
