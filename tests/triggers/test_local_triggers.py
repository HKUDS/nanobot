from __future__ import annotations

import asyncio
import errno
import json
import os
from contextlib import suppress
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.automation_turns import AutomationTurnError
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.triggers.local_runner import run_local_trigger_queue
from nanobot.triggers.local_store import LocalTriggerStore, TriggerDisabledError
from nanobot.triggers.local_types import LocalTrigger, TriggerDelivery
from nanobot.webui.metadata import WEBUI_MESSAGE_SOURCE_METADATA_KEY, WEBUI_TURN_METADATA_KEY


def _channel_is_enabled(_name: str) -> bool:
    return True


def _write_delivery_file(path: Path, *, trigger_id: str, delivery_id: str) -> None:
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "delivery": {
                    "id": delivery_id,
                    "triggerId": trigger_id,
                    "content": "queued",
                    "createdAtMs": 1,
                    "attempts": 0,
                    "lastError": None,
                },
            }
        ),
        encoding="utf-8",
    )


def _read_run_record(store: LocalTriggerStore, run_id: str) -> dict:
    return json.loads((store.runs_dir / f"{run_id}.json").read_text(encoding="utf-8"))


def test_trigger_store_lifecycle_and_atomic_fsync_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Multiple triggers per session receive unique trg_ IDs.
    multi_dir = tmp_path / "multi"
    multi_dir.mkdir()
    store = LocalTriggerStore(multi_dir)
    first = store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    second = store.create(
        name="CI summary",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    triggers = store.list_for_session("websocket:chat-1")
    assert {trigger.id for trigger in triggers} == {first.id, second.id}
    assert first.id.startswith("trg_")
    assert second.id.startswith("trg_")
    assert first.id != second.id

    # Atomic writes tolerate unsupported directory fsync (EINVAL on shared filesystems).
    fsync_dir = tmp_path / "fsync"
    fsync_dir.mkdir()
    fsync_store = LocalTriggerStore(fsync_dir)
    real_open = os.open
    real_close = os.close
    real_fsync = os.fsync
    directory_fds: set[int] = set()

    def fake_open(path: str, flags: int, *args: object, **kwargs: object) -> int:
        fd = real_open(path, flags, *args, **kwargs)
        if Path(path).name in {"triggers", "runs"}:
            directory_fds.add(fd)
        return fd

    def fake_fsync(fd: int) -> None:
        if fd in directory_fds:
            raise OSError(errno.EINVAL, "Invalid argument")
        real_fsync(fd)

    def fake_close(fd: int) -> None:
        directory_fds.discard(fd)
        real_close(fd)

    with monkeypatch.context() as mp:
        mp.setattr(os, "open", fake_open)
        mp.setattr(os, "close", fake_close)
        mp.setattr(os, "fsync", fake_fsync)
        trigger = fsync_store.create(
            name="Shared folder safe",
            channel="websocket",
            chat_id="chat-1",
            session_key="websocket:chat-1",
        )
        assert fsync_store.get(trigger.id) is not None
        delivery = fsync_store.enqueue(trigger.id, "queued from shared folder")
        record = _read_run_record(fsync_store, delivery.id)
        assert record["content"] == "queued from shared folder"

    # Deleting a trigger removes its inbox/processing/failed files without affecting others.
    delete_dir = tmp_path / "delete"
    delete_dir.mkdir()
    delete_store = LocalTriggerStore(delete_dir)
    target = delete_store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    other = delete_store.create(
        name="CI summary",
        channel="websocket",
        chat_id="chat-2",
        session_key="websocket:chat-2",
    )
    inbox = delete_store.inbox_dir / "1-tdl_inbox.json"
    processing = delete_store.processing_dir / "2-tdl_processing.json"
    failed = delete_store.failed_dir / "3-tdl_failed.json"
    other_inbox = delete_store.inbox_dir / "4-tdl_other.json"
    _write_delivery_file(inbox, trigger_id=target.id, delivery_id="tdl_inbox")
    _write_delivery_file(processing, trigger_id=target.id, delivery_id="tdl_processing")
    _write_delivery_file(failed, trigger_id=target.id, delivery_id="tdl_failed")
    _write_delivery_file(other_inbox, trigger_id=other.id, delivery_id="tdl_other")

    assert delete_store.delete(target.id) is True
    assert delete_store.get(target.id) is None
    assert not inbox.exists()
    assert not processing.exists()
    assert not failed.exists()
    assert other_inbox.exists()
    assert delete_store.get(other.id) is not None


def test_pending_delivery_previews_prefers_next_processing_message(tmp_path: Path) -> None:
    store = LocalTriggerStore(tmp_path)
    trigger = store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    first = store.enqueue(trigger.id, "Review PR #4591\nFocus on the API contract.")
    claimed = store.claim_deliveries(limit=1)
    store.enqueue(trigger.id, "Review the next PR")

    assert [delivery.id for delivery in claimed] == [first.id]
    assert store.pending_delivery_previews() == {
        trigger.id: "Review PR #4591\nFocus on the API contract."
    }

    store.complete_delivery(claimed[0])

    assert store.pending_delivery_previews() == {trigger.id: "Review the next PR"}


def test_pending_delivery_previews_are_bounded_targeted_and_cached(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = LocalTriggerStore(tmp_path)
    target = store.create(
        name="Large audit",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    other = store.create(
        name="Other audit",
        channel="websocket",
        chat_id="chat-2",
        session_key="websocket:chat-2",
    )
    large_content = "payload-" * 1000
    first = store.enqueue(target.id, large_content)
    assert first.path is not None
    assert first.path.name.endswith(f"-{target.id}.json")
    queued_payload = json.loads(first.path.read_text(encoding="utf-8"))
    assert list(queued_payload) == ["version", "preview", "delivery"]
    assert queued_payload["delivery"]["content"] == large_content
    assert queued_payload["preview"]["content"].endswith("\n... (truncated)")
    claimed = store.claim_deliveries(limit=1)
    assert [delivery.id for delivery in claimed] == [first.id]
    store.enqueue(target.id, "later target payload")
    store.enqueue(other.id, "other session payload")

    reads = 0
    original = store._read_pending_delivery_preview_unlocked

    def track_read(
        path: Path,
        *,
        expected_trigger_id: str | None,
    ) -> tuple[str, str] | None:
        nonlocal reads
        reads += 1
        return original(path, expected_trigger_id=expected_trigger_id)

    monkeypatch.setattr(store, "_read_pending_delivery_preview_unlocked", track_read)

    previews = store.pending_delivery_previews([target.id])
    preview = previews[target.id]
    assert preview.startswith("payload-")
    assert preview.endswith("\n... (truncated)")
    assert len(preview) < len(large_content)
    assert reads == 1

    assert store.pending_delivery_previews([target.id]) == previews
    assert reads == 1

    store.complete_delivery(claimed[0])
    assert store.pending_delivery_previews([target.id]) == {
        target.id: "later target payload"
    }
    assert reads == 2


def test_pending_delivery_previews_support_legacy_queue_files(tmp_path: Path) -> None:
    store = LocalTriggerStore(tmp_path)
    trigger = store.create(
        name="Legacy queue",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    legacy = store.inbox_dir / "1-tdl_legacy.json"
    _write_delivery_file(legacy, trigger_id=trigger.id, delivery_id="tdl_legacy")

    assert store.pending_delivery_previews([trigger.id]) == {trigger.id: "queued"}


def test_pending_delivery_preview_cache_observes_external_enqueue(tmp_path: Path) -> None:
    gateway_store = LocalTriggerStore(tmp_path)
    trigger = gateway_store.create(
        name="External event",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    assert gateway_store.pending_delivery_previews([trigger.id]) == {}

    cli_store = LocalTriggerStore(tmp_path)
    cli_store.enqueue(trigger.id, "payload from another process")

    assert gateway_store.pending_delivery_previews([trigger.id]) == {
        trigger.id: "payload from another process"
    }


def test_trigger_store_enqueue_audit_truncation_and_rollback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Disabled trigger rejects enqueue.
    disabled_dir = tmp_path / "disabled"
    disabled_dir.mkdir()
    disabled_store = LocalTriggerStore(disabled_dir)
    disabled_trigger = disabled_store.create(
        name="Disabled",
        channel="telegram",
        chat_id="123",
        session_key="telegram:123",
    )
    disabled_store.enable(disabled_trigger.id, enabled=False)
    with pytest.raises(TriggerDisabledError):
        disabled_store.enqueue(disabled_trigger.id, "Review PR #4502")

    # Enqueue writes full trigger run audit record and updates last_message.
    audit_dir = tmp_path / "audit"
    audit_dir.mkdir()
    audit_store = LocalTriggerStore(audit_dir)
    audit_trigger = audit_store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
        origin_metadata={"webui": True},
    )
    delivery = audit_store.enqueue(audit_trigger.id, "Review PR #4591")
    record = _read_run_record(audit_store, delivery.id)
    assert record["run_id"] == delivery.id
    assert record["kind"] == "local_trigger"
    assert record["status"] == "queued"
    assert record["trigger_id"] == audit_trigger.id
    assert record["trigger_name"] == "PR review"
    assert record["delivery_id"] == delivery.id
    assert record["session_key"] == "websocket:chat-1"
    assert record["channel"] == "websocket"
    assert record["chat_id"] == "chat-1"
    assert record["sender_id"] == "trigger"
    assert record["content"] == "Review PR #4591"
    assert record["origin_metadata"] == {"webui": True}
    assert record["updated_at_ms"] > 0
    stored = audit_store.get(audit_trigger.id)
    assert stored is not None
    assert stored.last_message == "Review PR #4591"

    # Trigger save failure rolls back inbox delivery, run audit record, and last_message.
    rollback_dir = tmp_path / "rollback"
    rollback_dir.mkdir()
    rollback_store = LocalTriggerStore(rollback_dir)
    rollback_trigger = rollback_store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )

    def fail_save(_triggers: list[LocalTrigger]) -> None:
        raise OSError("store write failed")

    with monkeypatch.context() as mp:
        mp.setattr(rollback_store, "_save_triggers_unlocked", fail_save)
        with pytest.raises(OSError, match="store write failed"):
            rollback_store.enqueue(rollback_trigger.id, "Review PR #4591")
    assert list(rollback_store.inbox_dir.glob("*.json")) == []
    assert list(rollback_store.runs_dir.glob("*.json")) == []
    reloaded = LocalTriggerStore(rollback_dir).get(rollback_trigger.id)
    assert reloaded is not None
    assert reloaded.last_message == ""

    # Large content and response are truncated consistently in audit records and last_message.
    trunc_dir = tmp_path / "truncate"
    trunc_dir.mkdir()
    trunc_store = LocalTriggerStore(trunc_dir)
    trunc_trigger = trunc_store.create(
        name="Large audit",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    large_content = "content-" * 1000
    large_response = "response-" * 1000

    large_delivery = trunc_store.enqueue(trunc_trigger.id, large_content)
    queued_record = _read_run_record(trunc_store, large_delivery.id)
    assert queued_record["content"].startswith("content-")
    assert queued_record["content"].endswith("\n... (truncated)")
    assert len(queued_record["content"]) < len(large_content)
    stored_trunc = trunc_store.get(trunc_trigger.id)
    assert stored_trunc is not None
    assert stored_trunc.last_message == queued_record["content"]

    trunc_store.write_delivery_run_record(
        large_delivery,
        trigger=trunc_trigger,
        status="ok",
        response=large_response,
    )
    final_record = _read_run_record(trunc_store, large_delivery.id)
    assert final_record["content"].endswith("\n... (truncated)")
    assert final_record["response"].startswith("response-")
    assert final_record["response"].endswith("\n... (truncated)")
    assert len(final_record["response"]) < len(large_response)


@pytest.mark.asyncio
async def test_trigger_processing_recovery_in_store_and_queue_start(tmp_path: Path) -> None:
    # Store-level recovery requeues a claimed processing delivery with incremented attempts.
    store_dir = tmp_path / "store"
    store_dir.mkdir()
    store = LocalTriggerStore(store_dir)
    trigger = store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    store.enqueue(trigger.id, "Review PR #4591")

    claimed = store.claim_deliveries()
    assert len(claimed) == 1
    assert claimed[0].path is not None
    assert claimed[0].path.parent.name == "processing"
    assert LocalTriggerStore(store_dir).claim_deliveries() == []

    restarted = LocalTriggerStore(store_dir)
    assert restarted.recover_processing_deliveries() == 1

    reclaimed = restarted.claim_deliveries()
    assert len(reclaimed) == 1
    assert reclaimed[0].trigger_id == trigger.id
    assert reclaimed[0].content == "Review PR #4591"
    assert reclaimed[0].attempts == 1
    assert reclaimed[0].last_error == "delivery was recovered from interrupted processing"

    # Queue runner recovers orphaned processing deliveries automatically on startup.
    runner_dir = tmp_path / "runner"
    runner_dir.mkdir()
    runner_store = LocalTriggerStore(runner_dir)
    runner_trigger = runner_store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    runner_store.enqueue(runner_trigger.id, "Review PR #4591")
    assert len(runner_store.claim_deliveries()) == 1
    submitted: list[InboundMessage] = []

    async def _submit_turn(msg: InboundMessage):
        submitted.append(msg)
        return None

    restarted_runner_store = LocalTriggerStore(runner_dir)
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=restarted_runner_store,
            submit_turn=_submit_turn,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            if submitted:
                break
            await asyncio.sleep(0.01)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    assert len(submitted) == 1
    assert submitted[0].content == "Review PR #4591"
    assert submitted[0].metadata["_local_trigger"]["trigger_id"] == runner_trigger.id
    assert restarted_runner_store.claim_deliveries() == []


@pytest.mark.asyncio
async def test_local_trigger_queue_delivery_and_ack_lifecycle(tmp_path: Path) -> None:
    # Delivers to the trigger's saved session key even when different from channel:chat_id.
    saved_dir = tmp_path / "saved-session"
    saved_dir.mkdir()
    saved_store = LocalTriggerStore(saved_dir)
    saved_trigger = saved_store.create(
        name="Old trigger",
        channel="websocket",
        chat_id="chat-1",
        session_key="unified:default",
    )
    saved_store.enqueue(saved_trigger.id, "Process this delivery")
    submit_mock = AsyncMock()
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=saved_store,
            submit_turn=submit_mock,
            is_channel_enabled=_channel_is_enabled,
        )
    )
    try:
        async with asyncio.timeout(3):
            while not (current := saved_store.get(saved_trigger.id)) or current.last_status != "ok":
                await asyncio.sleep(0.01)
        message = submit_mock.await_args.args[0]
        assert message.session_key == "unified:default"
        assert (message.channel, message.chat_id) == ("websocket", "chat-1")
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    # Submits bound inbound message with fresh turn metadata and records ok status/response.
    bound_dir = tmp_path / "bound"
    bound_dir.mkdir()
    bound_store = LocalTriggerStore(bound_dir)
    bound_trigger = bound_store.create(
        name="PR review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
        origin_metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "old-turn"},
    )
    bound_delivery = bound_store.enqueue(bound_trigger.id, "Review PR #4502")
    submitted: list[InboundMessage] = []

    async def _submit_bound(msg: InboundMessage):
        submitted.append(msg)
        return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content="done")

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=bound_store,
            submit_turn=_submit_bound,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            if submitted:
                break
            await asyncio.sleep(0.01)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    assert len(submitted) == 1
    msg = submitted[0]
    assert msg.channel == "websocket"
    assert msg.chat_id == "chat-1"
    assert msg.sender_id == "trigger"
    assert msg.content == "Review PR #4502"
    assert msg.session_key_override == "websocket:chat-1"
    assert msg.metadata[WEBUI_TURN_METADATA_KEY].startswith(f"trigger:{bound_trigger.id}:")
    assert msg.metadata[WEBUI_TURN_METADATA_KEY] != "old-turn"
    assert msg.metadata[WEBUI_MESSAGE_SOURCE_METADATA_KEY] == {
        "kind": "local_trigger",
        "label": "PR review",
    }
    assert msg.metadata["_local_trigger"]["trigger_id"] == bound_trigger.id
    assert (
        msg.metadata["_local_trigger"]["persist_content"]
        == "Local trigger received: PR review\n\nReview PR #4502"
    )
    stored = bound_store.get(bound_trigger.id)
    assert stored is not None
    assert stored.last_status == "ok"
    assert stored.last_run_at_ms is not None
    assert bound_store.claim_deliveries() == []
    record = _read_run_record(bound_store, bound_delivery.id)
    assert record["status"] == "ok"
    assert record["response"] == "done"
    assert record["trigger_id"] == bound_trigger.id

    # Waits for submitted turn completion before acknowledging and clearing processing file.
    ack_dir = tmp_path / "wait-ack"
    ack_dir.mkdir()
    ack_store = LocalTriggerStore(ack_dir)
    ack_trigger = ack_store.create(
        name="CI review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    ack_delivery = ack_store.enqueue(ack_trigger.id, "Review failed CI")
    ack_submitted: list[InboundMessage] = []
    release = asyncio.Event()

    async def _submit_waiting(msg: InboundMessage):
        ack_submitted.append(msg)
        await release.wait()
        return None

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=ack_store,
            submit_turn=_submit_waiting,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            if ack_submitted:
                break
            await asyncio.sleep(0.01)

        assert len(ack_submitted) == 1
        assert list(ack_store.processing_dir.glob("*.json"))
        record = _read_run_record(ack_store, ack_delivery.id)
        assert record["status"] == "processing"
        stored = ack_store.get(ack_trigger.id)
        assert stored is not None
        assert stored.last_status is None

        release.set()
        for _ in range(100):
            stored = ack_store.get(ack_trigger.id)
            if stored and stored.last_status == "ok":
                break
            await asyncio.sleep(0.01)

        assert not list(ack_store.processing_dir.glob("*.json"))
        stored = ack_store.get(ack_trigger.id)
        assert stored is not None
        assert stored.last_status == "ok"
        assert ack_store.claim_deliveries() == []
        record = _read_run_record(ack_store, ack_delivery.id)
        assert record["status"] == "ok"
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_local_trigger_queue_error_and_interruption_handling(tmp_path: Path) -> None:
    # Unavailable target channel records error without submitting a turn.
    unavail_dir = tmp_path / "unavailable"
    unavail_dir.mkdir()
    unavail_store = LocalTriggerStore(unavail_dir)
    unavail_trigger = unavail_store.create(
        name="PR review",
        channel="telegram",
        chat_id="chat-1",
        session_key="telegram:chat-1",
    )
    unavail_delivery = unavail_store.enqueue(unavail_trigger.id, "Review PR #4502")
    submitted: list[InboundMessage] = []

    async def _submit_unused(msg: InboundMessage):
        submitted.append(msg)
        return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content="done")

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=unavail_store,
            submit_turn=_submit_unused,
            is_channel_enabled=lambda name: name == "websocket",
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            stored = unavail_store.get(unavail_trigger.id)
            if stored and stored.last_status == "error":
                break
            await asyncio.sleep(0.01)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    stored = unavail_store.get(unavail_trigger.id)
    assert submitted == []
    assert stored is not None
    assert stored.last_status == "error"
    assert stored.last_error == "target channel is not enabled: telegram"
    assert unavail_store.claim_deliveries() == []
    record = _read_run_record(unavail_store, unavail_delivery.id)
    assert record["status"] == "error"
    assert record["error"] == "target channel is not enabled: telegram"

    # Interrupted turn requeues delivery with attempts=1 and interrupted run status.
    interrupt_dir = tmp_path / "interrupted"
    interrupt_dir.mkdir()
    interrupt_store = LocalTriggerStore(interrupt_dir)
    interrupt_trigger = interrupt_store.create(
        name="CI review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    interrupt_delivery = interrupt_store.enqueue(interrupt_trigger.id, "Review failed CI")
    started = asyncio.Event()

    async def _submit_hang(_msg: InboundMessage):
        started.set()
        await asyncio.Future()

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=interrupt_store,
            submit_turn=_submit_hang,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

        reclaimed = interrupt_store.claim_deliveries()
        assert len(reclaimed) == 1
        assert reclaimed[0].trigger_id == interrupt_trigger.id
        assert reclaimed[0].attempts == 1
        assert reclaimed[0].last_error == "CancelledError"
        record = _read_run_record(interrupt_store, interrupt_delivery.id)
        assert record["status"] == "interrupted"
        assert record["attempts"] == 1
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    # Completed AutomationTurnError records error without retrying or leaving failed files.
    fail_dir = tmp_path / "agent-failure"
    fail_dir.mkdir()
    fail_store = LocalTriggerStore(fail_dir)
    fail_trigger = fail_store.create(
        name="CI review",
        channel="websocket",
        chat_id="chat-1",
        session_key="websocket:chat-1",
    )
    fail_delivery = fail_store.enqueue(fail_trigger.id, "Review failed CI")
    fail_started = asyncio.Event()

    async def _submit_error(_msg: InboundMessage):
        fail_started.set()
        raise AutomationTurnError("model failed")

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=fail_store,
            submit_turn=_submit_error,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        await asyncio.wait_for(fail_started.wait(), timeout=1)
        for _ in range(100):
            stored = fail_store.get(fail_trigger.id)
            if stored and stored.last_status == "error":
                break
            await asyncio.sleep(0.01)

        stored = fail_store.get(fail_trigger.id)
        assert stored is not None
        assert stored.last_status == "error"
        assert stored.last_error == "model failed"
        assert fail_store.claim_deliveries() == []
        assert not list(fail_store.processing_dir.glob("*.json"))
        assert not list(fail_store.failed_dir.glob("*.json"))
        record = _read_run_record(fail_store, fail_delivery.id)
        assert record["status"] == "error"
        assert record["error"] == "model failed"
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def test_local_trigger_types_from_dict_coercion_and_null_defaults() -> None:
    # Null timestamps and attempt counts coerce to 0.
    trigger = LocalTrigger.from_dict(
        {
            "id": "t1",
            "name": "n",
            "enabled": True,
            "channel": "websocket",
            "chatId": "c1",
            "sessionKey": "websocket:c1",
            "runHistory": [{"runAtMs": None, "status": "ok"}],
            "createdAtMs": None,
            "updatedAtMs": None,
        }
    )
    assert trigger.run_history[0].run_at_ms == 0
    assert trigger.created_at_ms == 0
    assert trigger.updated_at_ms == 0

    delivery = TriggerDelivery.from_dict(
        {
            "id": "d1",
            "triggerId": "t1",
            "content": "hi",
            "createdAtMs": None,
            "attempts": None,
        }
    )
    assert delivery.created_at_ms == 0
    assert delivery.attempts == 0

    # String lastRunAtMs coerces to int; null stays None.
    coerced = LocalTrigger.from_dict(
        {
            "id": "t1",
            "name": "n",
            "enabled": True,
            "channel": "websocket",
            "chatId": "c1",
            "sessionKey": "websocket:c1",
            "lastRunAtMs": "1710000000000",
            "createdAtMs": 1,
            "updatedAtMs": 1,
        }
    )
    assert coerced.last_run_at_ms == 1710000000000
    assert coerced.last_run_at_ms < 1710000000001

    trigger_null = LocalTrigger.from_dict(
        {
            "id": "t2",
            "name": "n",
            "enabled": True,
            "sessionKey": "websocket:c1",
            "lastRunAtMs": None,
            "createdAtMs": 1,
            "updatedAtMs": 1,
        }
    )
    assert trigger_null.last_run_at_ms is None

    # Null runHistory normalizes to an empty list.
    null_history = LocalTrigger.from_dict(
        {
            "id": "t1",
            "name": "n",
            "enabled": True,
            "channel": "websocket",
            "chatId": "c1",
            "sessionKey": "websocket:c1",
            "runHistory": None,
            "createdAtMs": 1,
            "updatedAtMs": 1,
        }
    )
    assert null_history.run_history == []
