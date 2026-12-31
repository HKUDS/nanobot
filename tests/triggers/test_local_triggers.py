from __future__ import annotations

import asyncio
import errno
import json
import os
from contextlib import suppress
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop, stop_loop

from nanobot.agent.subagent import ScheduledTaskResult, SubagentControlError, SubagentService
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.session.recovery import recovery_state_from_metadata
from nanobot.session.webui_turns import WebuiTurnCoordinator
from nanobot.triggers.local_runner import run_local_trigger_queue
from nanobot.triggers.local_store import LocalTriggerStore, TriggerDisabledError
from nanobot.triggers.local_types import LocalTrigger, TriggerDelivery
from nanobot.webui.metadata import WEBUI_MESSAGE_SOURCE_METADATA_KEY, WEBUI_TURN_METADATA_KEY
from nanobot.webui.recovery import RecoveryCoordinator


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


def test_trigger_store_enqueue_audit_truncation_and_rollback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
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
    subagents = MagicMock(spec=SubagentService)
    subagents.run_scheduled_task.return_value = ScheduledTaskResult("child", "")

    restarted_runner_store = LocalTriggerStore(runner_dir)
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=restarted_runner_store,
            subagents=subagents,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            if subagents.run_scheduled_task.await_count:
                break
            await asyncio.sleep(0.01)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    subagents.run_scheduled_task.assert_awaited_once()
    assert subagents.run_scheduled_task.await_args.kwargs["instructions"] == "Review PR #4591"
    assert restarted_runner_store.get(runner_trigger.id).last_status == "ok"
    assert restarted_runner_store.claim_deliveries() == []


@pytest.mark.asyncio
async def test_local_trigger_queue_delivery_and_ack_lifecycle(tmp_path: Path) -> None:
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
    subagents = MagicMock(spec=SubagentService)
    subagents.run_scheduled_task.return_value = ScheduledTaskResult("child", "done")
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=saved_store,
            subagents=subagents,
            is_channel_enabled=_channel_is_enabled,
        )
    )
    try:
        async with asyncio.timeout(3):
            while not (current := saved_store.get(saved_trigger.id)) or current.last_status != "ok":
                await asyncio.sleep(0.01)
        args = subagents.run_scheduled_task.await_args.kwargs
        assert args["parent_key"] == "unified:default"
        assert args["origin"] == ("websocket", "chat-1", {})
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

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
    subagents.reset_mock()
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=bound_store,
            subagents=subagents,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            if subagents.run_scheduled_task.await_count:
                break
            await asyncio.sleep(0.01)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    subagents.run_scheduled_task.assert_awaited_once()
    assert subagents.run_scheduled_task.await_args.kwargs == {
        "kind": "local_trigger", "name": "PR review", "instructions": "Review PR #4502",
        "parent_key": "websocket:chat-1", "origin": ("websocket", "chat-1", {"webui": True}),
        "run_id": bound_delivery.id,
    }
    stored = bound_store.get(bound_trigger.id)
    assert stored is not None
    assert stored.last_status == "ok"
    assert stored.last_run_at_ms is not None
    assert bound_store.claim_deliveries() == []
    record = _read_run_record(bound_store, bound_delivery.id)
    assert record["status"] == "ok"
    assert record["response"] == "done"
    assert record["trigger_id"] == bound_trigger.id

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
    release = asyncio.Event()

    async def _submit_waiting(*_args, **_kwargs):
        await release.wait()
        return ScheduledTaskResult("child", "")

    subagents.reset_mock()
    subagents.run_scheduled_task.side_effect = _submit_waiting

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=ack_store,
            subagents=subagents,
            is_channel_enabled=_channel_is_enabled,
            poll_interval_s=0.01,
        )
    )
    try:
        for _ in range(100):
            if subagents.run_scheduled_task.await_count:
                break
            await asyncio.sleep(0.01)

        subagents.run_scheduled_task.assert_awaited_once()
        assert ack_store.pending_automations_for_session(ack_trigger.session_key) == {("local_trigger", ack_trigger.id)}
        assert not ack_store.pending_automations_for_session("websocket:other")
        assert list(ack_store.processing_dir.glob("*.json"))
        record = _read_run_record(ack_store, ack_delivery.id)
        assert record["status"] == "processing"
        stored = ack_store.get(ack_trigger.id)
        assert stored is not None
        assert stored.last_status is None

        paused = []
        for status, error in ((None, None), ("ok", None), ("error", "model failed")):
            trigger = ack_store.create(
                name="Follow-up", channel="websocket", chat_id="chat-1", session_key=ack_trigger.session_key,
            )
            if status:
                ack_store.record_delivery(trigger.id, status=status, error=error, run_at_ms=1)
            queued = ack_store.enqueue(trigger.id, "Waiting for CI review")
            snapshot = ack_store.enable(trigger.id, enabled=False)
            assert snapshot is not None
            paused.append((snapshot, queued.id))

        release.set()
        async with asyncio.timeout(3):
            while any(ack_store.inbox_dir.iterdir()) or any(ack_store.processing_dir.iterdir()):
                await asyncio.sleep(0.01)

        subagents.run_scheduled_task.assert_awaited_once()
        for snapshot, delivery_id in paused:
            assert ack_store.get(snapshot.id) == snapshot
            record = _read_run_record(ack_store, delivery_id)
            assert record["status"] == "skipped"
            assert record["attempts"] == 0
        assert not list(ack_store.failed_dir.glob("*.json"))
        stored = ack_store.get(ack_trigger.id)
        assert stored is not None
        assert stored.last_status == "ok"
        assert ack_store.claim_deliveries() == []
        assert not ack_store.pending_automations_for_session(ack_trigger.session_key)
        record = _read_run_record(ack_store, ack_delivery.id)
        assert record["status"] == "ok"
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_local_trigger_queue_error_and_interruption_handling(tmp_path: Path) -> None:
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
    subagents = MagicMock(spec=SubagentService)

    task = asyncio.create_task(
        run_local_trigger_queue(
            store=unavail_store,
            subagents=subagents,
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
    subagents.run_scheduled_task.assert_not_awaited()
    assert stored is not None
    assert stored.last_status == "error"
    assert stored.last_error == "target channel is not enabled: telegram"
    assert unavail_store.claim_deliveries() == []
    record = _read_run_record(unavail_store, unavail_delivery.id)
    assert record["status"] == "error"
    assert record["error"] == "target channel is not enabled: telegram"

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

    async def _submit_hang(*_args, **_kwargs):
        started.set()
        await asyncio.Future()

    subagents.run_scheduled_task.side_effect = _submit_hang
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=interrupt_store,
            subagents=subagents,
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

    async def _submit_error(*_args, **_kwargs):
        fail_started.set()
        raise SubagentControlError("model failed")

    subagents.run_scheduled_task.side_effect = _submit_error
    task = asyncio.create_task(
        run_local_trigger_queue(
            store=fail_store,
            subagents=subagents,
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


@pytest.mark.parametrize(
    ("case", "reply", "shown"),
    [
        ("quiet", " NO_NOTIFY\n", None),
        ("report", "Docs changed", "Docs changed"),
        ("mention", "Issue 42 mentions NO_NOTIFY", "Issue 42 mentions NO_NOTIFY"),
        ("blank", None, None),
        ("error", "NO_NOTIFY", None),
    ],
    ids=["quiet", "report", "mention", "blank", "error"],
)
async def test_local_trigger_stays_silent_only_when_asked(
    tmp_path: Path, case: str, reply: str | None, shown: str | None,
) -> None:
    requests: list[dict] = []

    async def respond(**kwargs):
        requests.append(kwargs)
        if len(requests) == 1:
            return LLMResponse(content=None, tool_calls=[
                ToolCallRequest(id="check", name="list_dir", arguments={"path": "."}),
            ])
        if shown and len(requests) == 3:
            return LLMResponse(content="Report for the user")
        return LLMResponse(content=reply, finish_reason="error" if case == "error" else "stop")

    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.can_resume_conversation_state.return_value = False
    provider.chat_stream_with_retry = respond
    provider.chat_with_retry = respond
    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=provider, model="test-model")
    key = "websocket:docs"
    await loop.sessions.state.get_header(key)
    await loop.sessions.state.update_metadata(key, {"webui": True})
    WebuiTurnCoordinator(
        bus=bus, sessions=loop.sessions, recovery=RecoveryCoordinator(loop.sessions, bus),
    ).subscribe()
    store = LocalTriggerStore(tmp_path)
    trigger = store.create(
        name="Docs check", channel="websocket", chat_id="docs", session_key=key,
        origin_metadata={"webui": True},
    )
    delivery = store.enqueue(trigger.id, "Run check_docs; stay silent if nothing changed")
    queue = asyncio.create_task(run_local_trigger_queue(
        store=store, subagents=loop.subagents,
        is_channel_enabled=_channel_is_enabled, poll_interval_s=0.01,
    ))
    try:
        async with asyncio.timeout(10):
            while store.get(trigger.id).last_status is None:
                await asyncio.sleep(0.01)
        session = await loop.sessions.state.read_replay(key)
        assert not session.messages, "A silent check must not write task or reply into the parent chat"
        assert not recovery_state_from_metadata(session.metadata)
        failed = case in {"blank", "error"}
        record = _read_run_record(store, delivery.id)
        assert record["status"] == ("error" if failed else "ok")
        assert (record.get("response") or None) == shown
        assert "NO_NOTIFY" in str(requests[0]["messages"][-1]["content"])
        assert len(requests) > 2 if case == "blank" else len(requests) == 2
        child, = await loop.subagents.alist_for_parent(key)
        assert child["state"] == ("error" if failed else "done")
        if not failed:
            assert record["check_session_key"] == child["session_key"]
        while bus.outbound_size:
            outbound = await bus.consume_outbound()
            if outbound.content:
                assert f"{outbound.channel}:{outbound.chat_id}" == child["session_key"]
        assert bus.inbound_size == int(bool(shown))
        if shown:
            notice = await bus.consume_inbound()
            assert notice.session_key == key
            assert notice.metadata[DELIVERY_RUN_META] == delivery.id
            assert notice.metadata[WEBUI_MESSAGE_SOURCE_METADATA_KEY] == {"kind": "local_trigger", "label": "Docs check"}
            assert shown in notice.content
            await loop._dispatch_inbound(notice)
            async with asyncio.timeout(5):
                while key in loop._pending_queues:
                    await asyncio.sleep(0.01)
            assert len(requests) == 3
            parent = await loop.sessions.state.read_replay(key)
            assert parent.messages[-1]["content"] == "Report for the user"
    finally:
        queue.cancel()
        with suppress(asyncio.CancelledError):
            await queue
        await loop.aclose()


async def test_trigger_runs_without_a_busy_chats_history_and_reports_to_its_topic(tmp_path: Path) -> None:
    key = "telegram:1"
    bus = MessageBus()
    started, resume = asyncio.Event(), asyncio.Event()
    requests = []

    async def respond(**kwargs):
        requests.append(str(kwargs["messages"]))
        if len(requests) == 1:
            started.set()
            await resume.wait()
            return LLMResponse(content="NO_NOTIFY")
        if len(requests) == 2:
            return LLMResponse(content="Docs changed")
        return LLMResponse(content="Here is the report")

    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.can_resume_conversation_state.return_value = False
    provider.chat_stream_with_retry = respond
    provider.chat_with_retry = respond
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=provider, model="test-model")
    store = LocalTriggerStore(tmp_path)
    trigger = store.create(
        name="Docs check", channel="telegram", chat_id="1", session_key=key,
        origin_metadata={"message_thread_id": 42},
    )
    worker = asyncio.create_task(loop.run())
    queue = asyncio.create_task(run_local_trigger_queue(
        store=store, subagents=loop.subagents, is_channel_enabled=_channel_is_enabled, poll_interval_s=0.01,
    ))
    try:
        async with asyncio.timeout(10):
            await bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="user", chat_id="1", content="Private question about the silence marker",
                metadata={"message_thread_id": 7},
            ))
            await started.wait()
            delivery = store.enqueue(trigger.id, "Check the docs")
            while store.get(trigger.id).last_status is None:
                await asyncio.sleep(0.01)
            assert store.get(trigger.id).last_status == "ok"
            assert len(requests) == 2
            assert "Check the docs" in requests[1] and "Private question" not in requests[1]
            resume.set()
            replies = []
            while len(replies) < 2:
                msg = await bus.consume_outbound()
                if msg.content and msg.event is None:
                    replies.append(msg)
            user, report = replies
            assert user.content == "NO_NOTIFY" and user.metadata["message_thread_id"] == 7
            assert report.content == "Here is the report" and report.metadata["message_thread_id"] == 42
            assert report.delivery.run_id == delivery.id
    finally:
        resume.set()
        queue.cancel()
        with suppress(asyncio.CancelledError):
            await queue
        await stop_loop(loop, worker, timeout=5)
