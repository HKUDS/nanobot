from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import datetime

from loguru import logger

from nanobot.agent.subagent import SubagentControlError, SubagentService
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.triggers.local_types import LocalTrigger, TriggerDelivery
from nanobot.utils.prompt_templates import render_template


async def run_local_trigger_queue(
    *,
    store: LocalTriggerStore,
    subagents: SubagentService,
    is_channel_enabled: Callable[[str], bool],
    poll_interval_s: float = 0.5,
    admission: RuntimeAdmission | None = None,
) -> None:
    gate = admission if admission is not None else RuntimeAdmission()
    logger.info("Local trigger queue started")
    await gate.wait_until_open()
    recovered = store.recover_processing_deliveries()
    if recovered:
        logger.warning(
            "Trigger: recovered {} interrupted delivery file(s) from processing",
            recovered,
        )
    while True:
        await gate.wait_until_open()
        with gate.activity():
            deliveries = store.claim_deliveries()
            for delivery in deliveries:
                await _run_delivery(
                    store, delivery, subagents=subagents,
                    is_channel_enabled=is_channel_enabled,
                )
        if not deliveries:
            await asyncio.sleep(poll_interval_s)


async def _run_delivery(
    store: LocalTriggerStore,
    delivery: TriggerDelivery,
    *,
    subagents: SubagentService,
    is_channel_enabled: Callable[[str], bool],
) -> None:
    try:
        trigger = store.get(delivery.trigger_id)
        if trigger is None:
            raise _TerminalDeliveryError("trigger not found")
        if not trigger.enabled:
            _write_delivery_run_record(store, delivery, trigger=trigger, status="skipped")
            store.complete_delivery(delivery)
            return
        if not is_channel_enabled(trigger.channel):
            raise _TerminalDeliveryError(f"target channel is not enabled: {trigger.channel}")

        store.write_delivery_run_record(delivery, trigger=trigger, status="processing")
        prompt = render_template(
            "agent/automation_check.md", strip=True, kind="local_trigger", message=delivery.content,
            started_at=datetime.now().astimezone().isoformat(timespec="seconds"),
        )
        with store.running(trigger):
            result = await subagents.run_scheduled_task(
                prompt, name=trigger.name, instructions=delivery.content, parent_key=trigger.session_key,
                origin=(trigger.channel, trigger.chat_id, trigger.origin_metadata),
                run_id=delivery.id, kind="local_trigger",
            )
        store.record_delivery(trigger.id, status="ok", run_at_ms=delivery.created_at_ms)
        _write_delivery_run_record(
            store, delivery, trigger=trigger, status="ok", response=result.content,
            check_session_key=result.session_key,
        )
        store.complete_delivery(delivery)
    except asyncio.CancelledError as exc:
        store.retry_delivery(delivery, str(exc) or exc.__class__.__name__)
        _write_delivery_run_record(
            store, delivery, status="interrupted", error=str(exc) or exc.__class__.__name__,
        )
        raise
    except (_TerminalDeliveryError, SubagentControlError) as exc:
        error = str(exc) or exc.__class__.__name__
        store.record_delivery(
            delivery.trigger_id, status="error", error=error, run_at_ms=delivery.created_at_ms,
        )
        _write_delivery_run_record(store, delivery, status="error", error=error)
        store.complete_delivery(delivery)
        logger.warning("Trigger: delivery {} for {} failed: {}", delivery.id, delivery.trigger_id, error)
    except Exception as exc:
        error = str(exc) or exc.__class__.__name__
        retried = store.retry_delivery(delivery, error)
        _write_delivery_run_record(
            store, delivery, status="retrying" if retried else "error", error=error,
        )
        store.record_delivery(
            delivery.trigger_id, status="error", error=error, run_at_ms=delivery.created_at_ms,
        )
        logger.exception(
            "Trigger: failed delivery {} for {}{}", delivery.id, delivery.trigger_id,
            "; queued retry" if retried else "; moved to failed queue",
        )


class _TerminalDeliveryError(RuntimeError):
    pass


def _write_delivery_run_record(
    store: LocalTriggerStore,
    delivery: TriggerDelivery,
    *,
    status: str,
    trigger: LocalTrigger | None = None,
    error: str | None = None,
    response: str | None = None,
    check_session_key: str | None = None,
) -> None:
    try:
        store.write_delivery_run_record(
            delivery, trigger=trigger, status=status, error=error, response=response,
            check_session_key=check_session_key,
        )
    except Exception:
        logger.exception("Trigger: failed to write run record for delivery {}", delivery.id)
