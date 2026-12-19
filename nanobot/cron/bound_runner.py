from __future__ import annotations

import asyncio
import hashlib
import time
import uuid
from datetime import datetime
from typing import Any, Protocol

from nanobot.agent.subagent import SubagentControlError, SubagentService
from nanobot.cron.session_delivery import origin_delivery_context
from nanobot.cron.types import CronJob, CronRunResult
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.prompt_templates import render_template


class BoundCronAgent(Protocol):
    @property
    def subagents(self) -> SubagentService: ...


class CronRunRecorder(Protocol):
    def write_run_record(self, run_id: str, record: dict[str, Any]) -> None:
        ...


async def run_bound_cron_job(
    job: CronJob,
    *,
    agent: BoundCronAgent,
    cron: CronRunRecorder,
) -> CronRunResult:
    """Record one child run independently of any later reply in the saved chat."""
    session_key = job.payload.session_key
    if not session_key:
        raise ValueError(f"cron job {job.id} is missing payload.session_key")

    message = job.payload.message
    now = time.time()
    started_at = datetime.fromtimestamp(now).astimezone().isoformat(timespec="seconds")
    prompt = render_template("agent/cron_check.md", strip=True, message=message, started_at=started_at)
    run_id = f"{job.id}:{int(now * 1000)}:{uuid.uuid4().hex[:8]}"
    record: dict[str, Any] = {
        "job_id": job.id,
        "job_name": job.name,
        "session_key": session_key,
        "prompt_ref": {
            "id": "cron.agent_turn.check",
            "version": 2,
            "sha256": hashlib.sha256(prompt.encode()).hexdigest(),
        },
        "prompt_vars": {"message": message, "started_at": started_at},
        "rendered_prompt": prompt,
    }
    queued_written = False

    def _write_queued() -> None:
        nonlocal queued_written
        cron.write_run_record(run_id, {**record, "status": "queued"})
        queued_written = True

    try:
        await shield_and_drain(asyncio.to_thread(_write_queued))
        result = await agent.subagents.run_scheduled_task(
            prompt, name=job.name, instructions=message, parent_key=session_key,
            origin=origin_delivery_context(job), run_id=run_id,
        )
    except (Exception, asyncio.CancelledError) as exc:
        error = str(exc) or type(exc).__name__
        if queued_written:
            await shield_and_drain(asyncio.to_thread(
                cron.write_run_record, run_id, {**record, "status": "error", "error": error},
            ))
        if isinstance(exc, SubagentControlError):
            return CronRunResult(run_id=run_id, response="", error=error)
        raise
    await shield_and_drain(asyncio.to_thread(
        cron.write_run_record,
        run_id,
        {**record, "status": "ok", "check_session_key": result.session_key, "response": result.content},
    ))
    return CronRunResult(run_id=run_id, response=result.content)
