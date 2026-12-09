from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from loguru import logger

from nanobot.agent.automation_turns import AutomationTurnError
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.session_events import NullTurnDeliveryPort, TurnDeliveryPort
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.triggers.local_session_turns import LOCAL_TRIGGER_META
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.triggers.local_types import LocalTrigger, TriggerDelivery


async def run_local_trigger_queue(
    *,
    store: LocalTriggerStore,
    submit_turn: Callable[[InboundMessage], Awaitable[OutboundMessage | None]] | None = None,
    is_channel_enabled: Callable[[str], bool],
    poll_interval_s: float = 0.5,
    batch_size: int = 20,
    admission: RuntimeAdmission | None = None,
    delivery_port: TurnDeliveryPort | None = None,
) -> None:
    """Poll local trigger deliveries and submit them as session turns."""
    if submit_turn is None:
        raise ValueError("run_local_trigger_queue requires submit_turn")
    gate = admission if admission is not None else RuntimeAdmission()
    port = delivery_port if delivery_port is not None else NullTurnDeliveryPort(None)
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
            deliveries = store.claim_deliveries(limit=batch_size)
            for delivery in deliveries:
                await _run_delivery(
                    store, delivery, submit_turn=submit_turn,
                    is_channel_enabled=is_channel_enabled,
                    delivery_port=port,
                )
        if not deliveries:
            await asyncio.sleep(poll_interval_s)


async def _run_delivery(
    store: LocalTriggerStore,
    delivery: TriggerDelivery,
    *,
    submit_turn: Callable[[InboundMessage], Awaitable[OutboundMessage | None]],
    is_channel_enabled: Callable[[str], bool],
    delivery_port: TurnDeliveryPort | None = None,
) -> None:
    port = delivery_port if delivery_port is not None else NullTurnDeliveryPort(None)
    try:
        await _deliver_delivery(
            store, delivery, submit_turn=submit_turn, is_channel_enabled=is_channel_enabled,
            delivery_port=port,
        )
        store.complete_delivery(delivery)
    except asyncio.CancelledError as exc:
        store.retry_delivery(delivery, str(exc) or exc.__class__.__name__)
        _write_delivery_run_record(
            store, delivery, status="interrupted", error=str(exc) or exc.__class__.__name__,
        )
        raise
    except _TerminalDeliveryError as exc:
        store.record_delivery(
            delivery.trigger_id, status="error", error=str(exc), run_at_ms=delivery.created_at_ms,
        )
        _write_delivery_run_record(store, delivery, status="error", error=str(exc))
        store.complete_delivery(delivery)
        logger.warning(
            "Trigger: dropped delivery {} for {}: {}", delivery.id, delivery.trigger_id, exc,
        )
    except AutomationTurnError as exc:
        error = str(exc) or exc.__class__.__name__
        store.record_delivery(
            delivery.trigger_id, status="error", error=error, run_at_ms=delivery.created_at_ms,
        )
        _write_delivery_run_record(store, delivery, status="error", error=error)
        store.complete_delivery(delivery)
        logger.warning(
            "Trigger: delivery {} for {} reached the agent but failed: {}",
            delivery.id, delivery.trigger_id, error,
        )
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


async def _deliver_delivery(
    store: LocalTriggerStore,
    delivery: TriggerDelivery,
    *,
    submit_turn: Callable[[InboundMessage], Awaitable[OutboundMessage | None]],
    is_channel_enabled: Callable[[str], bool],
    delivery_port: TurnDeliveryPort | None = None,
) -> None:
    port = delivery_port if delivery_port is not None else NullTurnDeliveryPort(None)
    trigger = store.get(delivery.trigger_id)
    if trigger is None:
        raise _TerminalDeliveryError("trigger not found")
    if not trigger.enabled:
        raise _TerminalDeliveryError("trigger is disabled")
    channel = trigger.channel
    chat_id = trigger.chat_id
    origin_metadata = dict(trigger.origin_metadata or {})
    if (not channel or not chat_id) and trigger.session_key:
        resolved = port.resolve_session_target(trigger.session_key)
        if resolved is not None:
            channel, chat_id, resolved_meta = resolved
            origin_metadata = {**resolved_meta, **origin_metadata}
    if not is_channel_enabled(channel):
        raise _TerminalDeliveryError(f"target channel is not enabled: {channel}")

    store.write_delivery_run_record(delivery, trigger=trigger, status="processing")
    msg = InboundMessage(
        channel=channel,
        sender_id=trigger.sender_id,
        chat_id=chat_id,
        content=delivery.content,
        metadata=_delivery_metadata(
            trigger,
            delivery,
            channel=channel,
            origin_metadata=origin_metadata,
            delivery_port=port,
        ),
        session_key_override=trigger.session_key,
    )
    response = await submit_turn(msg)
    store.record_delivery(
        trigger.id,
        status="ok",
        run_at_ms=delivery.created_at_ms,
    )
    _write_delivery_run_record(
        store,
        delivery,
        trigger=trigger,
        status="ok",
        response=response.content if response else "",
    )


def _write_delivery_run_record(
    store: LocalTriggerStore,
    delivery: TriggerDelivery,
    *,
    status: str,
    trigger: LocalTrigger | None = None,
    error: str | None = None,
    response: str | None = None,
) -> None:
    try:
        store.write_delivery_run_record(
            delivery,
            trigger=trigger,
            status=status,
            error=error,
            response=response,
        )
    except Exception:
        logger.exception(
            "Trigger: failed to write run record for delivery {}",
            delivery.id,
        )


def _delivery_metadata(
    trigger: LocalTrigger,
    delivery: TriggerDelivery,
    *,
    channel: str | None = None,
    origin_metadata: dict[str, Any] | None = None,
    delivery_port: TurnDeliveryPort | None = None,
) -> dict[str, Any]:
    port = delivery_port if delivery_port is not None else NullTurnDeliveryPort(None)
    effective_channel = channel if channel is not None else trigger.channel
    base_metadata = dict(origin_metadata if origin_metadata is not None else (trigger.origin_metadata or {}))
    metadata = port.prepare_automation_metadata(
        effective_channel,
        base_metadata,
        kind="local_trigger",
        source_id=trigger.id,
        source_label=trigger.name,
    )
    metadata[LOCAL_TRIGGER_META] = {
        "trigger_id": trigger.id,
        "trigger_name": trigger.name,
        "delivery_id": delivery.id,
        "created_at_ms": delivery.created_at_ms,
        "persist_content": _history_content(trigger, delivery),
    }
    return metadata


def _history_content(trigger: LocalTrigger, delivery: TriggerDelivery) -> str:
    label = trigger.name.strip() if trigger.name else trigger.id
    return f"Local trigger received: {label}\n\n{delivery.content}"
