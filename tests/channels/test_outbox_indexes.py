from __future__ import annotations

import os
import sqlite3
import time
from contextlib import closing
from pathlib import Path

import pytest

from nanobot.bus.delivery import DeliveryRequest
from nanobot.bus.events import OutboundMessage
from nanobot.channels.linear.state import LinearStateStore
from nanobot.channels.outbox import DeliveryOutbox


def _plan_lines(path: Path, sql: str, params: tuple[object, ...] = ()) -> list[str]:
    with closing(sqlite3.connect(path)) as db:
        return [str(row[3]) for row in db.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()]


def _message(run_id: str = "run-1", chat_id: str = "chat-1", content: str = "hello") -> OutboundMessage:
    return OutboundMessage(
        "whatsapp",
        chat_id,
        content,
        delivery=DeliveryRequest(run_id, f"whatsapp:{chat_id}", None),
    )


def test_delivery_outbox_indexes_journal_mode_and_steady_state_connect(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outbox = DeliveryOutbox(tmp_path / "delivery" / "outbox.sqlite3")
    first = _message("run-1", "chat-1", "first")
    outbox.record(first)

    with closing(sqlite3.connect(outbox.path)) as db:
        mode = str(db.execute("PRAGMA journal_mode").fetchone()[0]).lower()
        indexes = {
            str(row[0])
            for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='deliveries'"
            ).fetchall()
        }

    assert mode != "wal"
    assert {"deliveries_pending_idx", "deliveries_status_updated_idx"} <= indexes

    ready_plan = _plan_lines(
        outbox.path,
        "SELECT payload FROM deliveries WHERE status='pending' AND next_attempt<=? ORDER BY created LIMIT ?",
        (time.time() + 60, 256),
    )
    assert any("SEARCH deliveries USING INDEX deliveries_pending_idx" in line for line in ready_plan)
    assert not any("SCAN deliveries" in line for line in ready_plan)

    count_plan = _plan_lines(
        outbox.path,
        "SELECT count(*) FROM deliveries WHERE status IN ('pending','sending')",
    )
    assert any("USING COVERING INDEX deliveries_" in line or "USING INDEX deliveries_" in line for line in count_plan)
    assert not any("SCAN deliveries" in line for line in count_plan)

    expired_plan = _plan_lines(
        outbox.path,
        "UPDATE deliveries SET status='failed', payload=NULL, error='expired', updated=? "
        "WHERE status='pending' AND created<=?",
        (time.time(), 0.0),
    )
    assert any("SEARCH deliveries USING INDEX deliveries_" in line for line in expired_plan)
    assert not any("SCAN deliveries" in line for line in expired_plan)

    updated_plan = _plan_lines(
        outbox.path,
        "SELECT id FROM deliveries WHERE status='sent' ORDER BY updated DESC LIMIT 10",
    )
    assert any("deliveries_status_updated_idx" in line for line in updated_plan)
    assert not any("USE TEMP B-TREE" in line for line in updated_plan)

    open_calls = 0
    real_open = os.open

    def count_open(*args, **kwargs) -> int:
        nonlocal open_calls
        open_calls += 1
        return real_open(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(os, "open", count_open)
        assert len(outbox.ready()) == 1
        outbox.record(_message("run-2", "chat-2", "second"))
        assert open_calls == 0

        outbox.path.unlink()
        outbox.record(_message("run-3", "chat-3", "recreated"))
        assert open_calls == 1
    assert [msg.content for msg in outbox.ready()] == ["recreated"]


def test_linear_state_store_indexes_and_batch_claim(tmp_path: Path) -> None:
    store = LinearStateStore(tmp_path / "linear" / "state.sqlite3")
    for idx in range(5):
        assert store.enqueue_webhook(f"delivery-{idx}", {"index": idx})

    with closing(sqlite3.connect(store.path)) as db:
        indexes = {
            str(row[0])
            for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='index' "
                "AND tbl_name IN ('webhook_events', 'webhook_receipts')"
            ).fetchall()
        }

    assert {"webhook_events_pending_idx", "webhook_receipts_received_idx"} <= indexes

    claim_plan = _plan_lines(
        store.path,
        "SELECT delivery_id, payload_json, attempts FROM webhook_events "
        "WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at LIMIT ?",
        (time.time() + 60, 20),
    )
    assert any("SEARCH webhook_events USING INDEX webhook_events_pending_idx" in line for line in claim_plan)
    assert not any("SCAN webhook_events" in line for line in claim_plan)

    recover_plan = _plan_lines(
        store.path,
        "UPDATE webhook_events SET status = 'pending' WHERE status = 'processing'",
    )
    assert any("SEARCH webhook_events USING INDEX webhook_events_pending_idx" in line for line in recover_plan)

    receipt_plan = _plan_lines(
        store.path,
        "DELETE FROM webhook_receipts WHERE received_at < ?",
        (0.0,),
    )
    assert any("SEARCH webhook_receipts USING INDEX webhook_receipts_received_idx" in line for line in receipt_plan)
    assert not any("SCAN webhook_receipts" in line for line in receipt_plan)

    claimed = store.claim_webhooks(limit=3)
    assert [item.delivery_id for item in claimed] == ["delivery-0", "delivery-1", "delivery-2"]
    assert [item.payload for item in claimed] == [{"index": 0}, {"index": 1}, {"index": 2}]

    rest = store.claim_webhooks(limit=10)
    assert [item.delivery_id for item in rest] == ["delivery-3", "delivery-4"]
    assert store.claim_webhooks(limit=10) == []
