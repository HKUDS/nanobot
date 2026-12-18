import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.channels import manager as manager_module
from nanobot.channels.base import BaseChannel
from nanobot.channels.manager import ChannelManager
from nanobot.config.schema import Config
from nanobot.runtime_admission import RuntimeBusyError


def make_manager(*, config_path=None):
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    manager = ChannelManager(config, MessageBus(), config_path=config_path)
    channel = MagicMock(spec=BaseChannel)
    channel.send = AsyncMock()
    channel.stop = AsyncMock()
    channel.has_pending_delivery = False
    channel.preserve_turn_failure_event = False
    manager.channels["websocket"] = channel
    return manager, channel


async def wait_until(predicate):
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(0)


async def test_scheduled_delivery_admission_failure_notice_and_cancel_before_claim(tmp_path, monkeypatch):
    from nanobot.bus.delivery import DeliveryRequest

    # Scheduled delivery admits the channel's own failure notice and persists it in the outbox.
    notice_dir = tmp_path / "notice"
    notice_dir.mkdir()
    manager, channel = make_manager(config_path=notice_dir / "config.json")
    manager.channels["telegram"] = channel
    channel.format_turn_failure_notice.return_value = "La réponse a atteint la limite de sortie."
    notice = TurnFailureNotice(failure_kind="model", failure_error_kind="empty_final_response_length")
    delivery = DeliveryRequest("run", "telegram:chat", "generation")
    await manager.bus.publish_outbound(OutboundMessage(
        "telegram", "chat", "", metadata={"message_thread_id": 42}, event=notice, delivery=delivery,
    ))
    # A crash before the dispatcher even starts must recover the channel's presentation.
    [pending] = manager._outbox.ready()
    assert (pending.content, pending.event, pending.delivery) == (
        "La réponse a atteint la limite de sortie.", None, delivery,
    )
    manager._dispatch_task = asyncio.create_task(manager._dispatch_outbound())
    try:
        await wait_until(lambda: not manager.has_pending_delivery)
        channel.send.assert_awaited_once()
        msg = channel.send.await_args.args[0]
        assert (msg.channel, msg.chat_id, msg.metadata) == ("telegram", "chat", {"message_thread_id": 42})
        assert (msg.content, msg.delivery_id) == (pending.content, pending.delivery_id)
        channel.format_turn_failure_notice.assert_called_once()
        original_event, original_msg = channel.format_turn_failure_notice.call_args.args
        assert original_msg.event is original_event is notice
        assert original_msg.content == ""
    finally:
        await manager.stop_all()

    # Delivery has no idle gap between queue dispatch and send, and parks late notices while paused.
    with monkeypatch.context() as mp:
        manager, channel = make_manager()
        started, release = asyncio.Event(), asyncio.Event()
        observations = []
        consume = manager.bus.consume_outbound

        def require_busy():
            if manager.bus.admission.paused:
                observations.append("parked")
                return
            with pytest.raises(RuntimeBusyError):
                with manager.bus.admission.pause_if_idle(lambda: False):
                    pytest.fail("Delivery was incorrectly reported idle")
            observations.append("busy")
            assert not manager.bus.admission.paused

        async def dequeue():
            message = await consume()
            asyncio.get_running_loop().call_soon(require_busy)
            return message

        async def send(message):
            started.set()
            await release.wait()

        mp.setattr(manager.bus, "consume_outbound", dequeue)
        channel.send.side_effect = send
        await manager.bus.publish_outbound(OutboundMessage("websocket", "chat", "final reply"))
        require_busy()
        manager._dispatch_task = asyncio.create_task(manager._dispatch_outbound())
        try:
            await asyncio.wait_for(started.wait(), 2)
            assert manager.bus.outbound_size == 0
            require_busy()
            assert observations == ["busy", "busy", "busy"]
            release.set()
            await wait_until(lambda: not manager.has_pending_delivery)
            with manager.bus.admission.pause_if_idle(lambda: False):
                assert manager.bus.admission.paused
                # A late producer may queue a lifecycle notice while the consumer
                # is awaiting an empty queue. It must remain parked until admission
                # is restored, rather than start new transport writes under the gate.
                await manager.bus.publish_outbound(OutboundMessage("websocket", "chat", "late notice"))
                await wait_until(lambda: manager._outbound_dispatching)
                await wait_until(lambda: len(observations) == 4)
                channel.send.assert_awaited_once()
            assert not manager.bus.admission.paused
            await wait_until(lambda: not manager.has_pending_delivery)
            assert [call.args[0].content for call in channel.send.await_args_list] == ["final reply", "late notice"]
            assert observations == ["busy", "busy", "busy", "parked"]
        finally:
            release.set()
            await manager.stop_all()

    # Cancelling a scheduled delivery waiting for a send permit does not claim it.
    cancel_dir = tmp_path / "cancel"
    cancel_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(manager_module, "_OUTBOUND_CONCURRENCY", 1)
        config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
        manager = ChannelManager(config, MessageBus(), config_path=cancel_dir / "config.json")
        channel = MagicMock(spec=BaseChannel, send=AsyncMock())
        manager.channels["websocket"] = channel
        msg = OutboundMessage(
            "websocket", "scheduled", "result",
            delivery=DeliveryRequest("run", "websocket:scheduled", None),
        )
        manager._outbox.record(msg)
        claim = MagicMock(wraps=manager._outbox.claim)
        mp.setattr(manager._outbox, "claim", claim)
        await manager._outbound_sends.acquire()
        try:
            await manager._queue_outbound(channel, msg)
            await asyncio.sleep(0)
            await manager._cancel_outbound()
            claim.assert_not_called()
            channel.send.assert_not_awaited()
            assert [item.delivery_id for item in manager._outbox.ready()] == [msg.delivery_id]
            assert not manager._scheduled_deliveries
        finally:
            manager._outbound_sends.release()
            await manager._cancel_outbound()


async def test_batch_fifo_capping_boundaries_and_permit_isolation(tmp_path, monkeypatch):
    from nanobot.bus.delivery import DeliveryRequest

    # Ready batches are capped at 32 and preserve FIFO order.
    manager, channel = make_manager()
    channel.can_batch_send.return_value = True
    delivered = []

    async def send(msg):
        delivered.append([msg])

    async def send_batch(messages):
        delivered.append(list(messages))

    channel.send.side_effect = send
    channel.send_batch.side_effect = send_batch
    messages = [OutboundMessage("websocket", "chat", str(i)) for i in range(65)]
    try:
        for msg in messages:
            await manager._queue_outbound(channel, msg)
        await wait_until(lambda: not manager._outbound_tasks)
        assert delivered == [messages[:32], messages[32:64], messages[64:]]
        assert channel.send_batch.await_count == 2
        channel.send.assert_awaited_once_with(messages[-1])
    finally:
        await manager._cancel_outbound()

    # Batches preserve FIFO across non-eligible and scheduled boundaries.
    boundary_dir = tmp_path / "boundary"
    boundary_dir.mkdir()
    manager, channel = make_manager(config_path=boundary_dir / "config.json")
    channel.can_batch_send.side_effect = lambda previous, following: (
        previous.content != "boundary" and following.content != "boundary"
    )
    delivered = []

    async def send_b(msg):
        delivered.append([msg])

    async def send_batch_b(messages):
        delivered.append(list(messages))

    channel.send.side_effect = send_b
    channel.send_batch.side_effect = send_batch_b
    messages = [OutboundMessage("websocket", "chat", content) for content in (
        "first-a", "first-b", "boundary", "second-a", "second-b",
        "scheduled", "third-a", "third-b",
    )]
    scheduled = messages[5]
    scheduled.delivery = DeliveryRequest("run", "websocket:chat", None)
    manager._outbox.record(scheduled)
    try:
        for msg in messages:
            await manager._queue_outbound(channel, msg)
        await wait_until(lambda: not manager._outbound_tasks)
        assert delivered == [messages[:2], messages[2:3], messages[3:5], messages[5:6], messages[6:]]
        assert [call.args[0] for call in channel.send.await_args_list] == [messages[2], scheduled]
        assert manager._outbox.ready() == []
        assert not manager._scheduled_deliveries
    finally:
        await manager._cancel_outbound()

    # A batch waiting for a send permit cannot absorb later envelopes.
    with monkeypatch.context() as mp:
        mp.setattr(manager_module, "_OUTBOUND_CONCURRENCY", 1)
        manager, channel = make_manager()
        channel.can_batch_send.return_value = True
        messages = [OutboundMessage("websocket", "chat", str(i)) for i in range(4)]
        try:
            async with manager._outbound_sends:
                for msg in messages[:2]:
                    await manager._queue_outbound(channel, msg)
                await asyncio.sleep(0)
                channel.send_batch.assert_not_awaited()
                for msg in messages[2:]:
                    await manager._queue_outbound(channel, msg)
            await wait_until(lambda: not manager._outbound_tasks)
            assert [list(call.args[0]) for call in channel.send_batch.await_args_list] == [
                messages[:2], messages[2:],
            ]
            channel.send.assert_not_awaited()
        finally:
            await manager._cancel_outbound()


async def test_batch_admission_cancellation_and_partial_failure_semantics(monkeypatch):
    # Batch admission counts envelopes and cancellation releases them (both before-start and active).
    for start_batch in (False, True):
        with monkeypatch.context() as mp:
            mp.setattr(manager_module, "_OUTBOUND_PENDING_LIMIT", 4)
            mp.setattr(manager_module, "_OUTBOUND_CONCURRENCY", 1)
            manager, channel = make_manager()
            channel.can_batch_send.return_value = True
            started, release = asyncio.Event(), asyncio.Event()
            extra = None

            async def send_batch(messages, _started=started, _release=release):
                _started.set()
                await _release.wait()

            channel.send_batch.side_effect = send_batch
            try:
                for i in range(4):
                    await manager._queue_outbound(channel, OutboundMessage("websocket", "chat", str(i)))
                assert manager.has_pending_delivery
                if start_batch:
                    await asyncio.wait_for(started.wait(), 2)
                else:
                    # No yielding since queueing: cancel before the batch task starts.
                    channel.send_batch.assert_not_awaited()
                await manager._cancel_outbound()
                assert not manager.has_pending_delivery

                started.clear()
                recovered = [OutboundMessage("websocket", "chat", f"recovered-{i}") for i in range(4)]
                async with asyncio.timeout(2):
                    for msg in recovered:
                        await manager._queue_outbound(channel, msg)
                await asyncio.wait_for(started.wait(), 2)
                extra = asyncio.create_task(manager._queue_outbound(
                    channel, OutboundMessage("websocket", "other", "blocked admission"),
                ))
                await asyncio.sleep(0)
                assert not extra.done()
                extra.cancel()
                await asyncio.gather(extra, return_exceptions=True)
                release.set()
                await wait_until(lambda: not manager.has_pending_delivery)
                channel.send_batch.assert_awaited_with(tuple(recovered))
                assert channel.send_batch.await_count == 1 + int(start_batch)
                channel.send.assert_not_awaited()
            finally:
                if extra is not None:
                    extra.cancel()
                    await asyncio.gather(extra, return_exceptions=True)
                release.set()
                await manager._cancel_outbound()

    # Partially failed batch is not replayed and a later message proceeds.
    with monkeypatch.context() as mp:
        mp.setattr(manager_module, "_SEND_RETRY_DELAYS", (0,))
        manager, channel = make_manager()
        manager.config.channels.send_max_retries = 3
        channel.can_batch_send.return_value = True
        channel.should_retry_send_error.return_value = True
        started, fail = asyncio.Event(), asyncio.Event()
        delivered = []

        async def send_batch_fail(messages):
            delivered.append(messages[0].content)
            started.set()
            await fail.wait()
            raise OSError("transport failed after the first envelope")

        async def send_ok(msg):
            delivered.append(msg.content)

        channel.send_batch.side_effect = send_batch_fail
        channel.send.side_effect = send_ok
        batch = [OutboundMessage("websocket", "chat", content) for content in ("first", "unsent")]
        later = OutboundMessage("websocket", "chat", "later")
        try:
            for msg in batch:
                await manager._queue_outbound(channel, msg)
            await asyncio.wait_for(started.wait(), 2)
            await manager._queue_outbound(channel, later)
            await asyncio.sleep(0)
            assert delivered == ["first"]
            fail.set()
            await wait_until(lambda: not manager._outbound_tasks)
            channel.send_batch.assert_awaited_once_with(tuple(batch))
            channel.send.assert_awaited_once_with(later)
            assert delivered == ["first", "later"]
            assert not manager.has_pending_delivery
        finally:
            fail.set()
            await manager._cancel_outbound()


async def test_per_chat_ordering_and_retry_backoff_isolation(monkeypatch):
    # Ten chats keep per-chat FIFO order while one destination is blocked.
    manager, channel = make_manager()
    release = asyncio.Event()
    started = asyncio.Event()
    received = {str(i): [] for i in range(10)}

    async def send_blocked(msg):
        if msg.chat_id == "0":
            started.set()
            await release.wait()
        received[msg.chat_id].append(msg.content)

    channel.send.side_effect = send_blocked
    manager._dispatch_task = asyncio.create_task(manager._dispatch_outbound())
    try:
        for content in ("first", "last"):
            for i in range(10):
                await manager.bus.publish_outbound(OutboundMessage("websocket", str(i), content))
        await asyncio.wait_for(started.wait(), 2)
        await wait_until(lambda: all(len(received[str(i)]) == 2 for i in range(1, 10)))
        assert received["0"] == []
        assert all(received[str(i)] == ["first", "last"] for i in range(1, 10))
        release.set()
        await wait_until(lambda: not manager._outbound_tasks)
        assert received["0"] == ["first", "last"]
        assert manager._outbound_tails == {}
    finally:
        await manager.stop_all()

    # Retry backoff on one chat does not block other chats.
    with monkeypatch.context() as mp:
        mp.setattr(manager_module, "_SEND_RETRY_DELAYS", (0.1,))
        manager, channel = make_manager()
        retry_started = asyncio.Event()
        healthy_sent = asyncio.Event()
        attempts = 0

        async def send_retry(msg):
            nonlocal attempts
            if msg.chat_id == "retry":
                attempts += 1
                if attempts == 1:
                    retry_started.set()
                    raise OSError("temporary failure")
                assert healthy_sent.is_set()
            else:
                healthy_sent.set()

        channel.send.side_effect = send_retry
        channel.should_retry_send_error.return_value = True
        try:
            await manager._queue_outbound(channel, OutboundMessage("websocket", "retry", "a"))
            await asyncio.wait_for(retry_started.wait(), 2)
            await manager._queue_outbound(channel, OutboundMessage("websocket", "healthy", "b"))
            await wait_until(lambda: not manager._outbound_tasks)
            assert attempts == 2
            assert healthy_sent.is_set()
        finally:
            await manager._cancel_outbound()

    # All send slots in retry backoff still leave healthy chats live and preserve FIFO.
    with monkeypatch.context() as mp:
        mp.setattr(manager_module, "_SEND_RETRY_DELAYS", (0.6,))
        manager, channel = make_manager()
        failed = set()
        delivered = []

        async def send_backoff(msg):
            if msg.chat_id != "healthy" and msg.chat_id not in failed:
                failed.add(msg.chat_id)
                raise OSError("temporary failure")
            delivered.append((msg.chat_id, msg.content))

        channel.send.side_effect = send_backoff
        channel.should_retry_send_error.return_value = True
        try:
            for i in range(manager_module._OUTBOUND_CONCURRENCY):
                await manager._queue_outbound(channel, OutboundMessage("websocket", str(i), "first"))
            await wait_until(lambda: len(failed) == manager_module._OUTBOUND_CONCURRENCY)
            await manager._queue_outbound(channel, OutboundMessage("websocket", "0", "last"))
            await manager._queue_outbound(channel, OutboundMessage("websocket", "healthy", "ok"))
            async with asyncio.timeout(0.2):
                while ("healthy", "ok") not in delivered:
                    await asyncio.sleep(0)
            assert ("0", "last") not in delivered
            await wait_until(lambda: not manager._outbound_tasks)
            assert [content for chat, content in delivered if chat == "0"] == ["first", "last"]
        finally:
            await manager._cancel_outbound()
        assert not manager._outbound_tails


async def test_outbound_bounds_channel_stop_and_dispatcher_shutdown(monkeypatch):
    # Pending and concurrent sends are bounded and cancellable.
    with monkeypatch.context() as mp:
        mp.setattr(manager_module, "_OUTBOUND_PENDING_LIMIT", 4)
        mp.setattr(manager_module, "_OUTBOUND_CONCURRENCY", 2)
        manager, channel = make_manager()
        blocked = asyncio.Event()
        active = 0
        peak = 0

        async def send_bounded(msg):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            try:
                await blocked.wait()
            finally:
                active -= 1

        channel.send.side_effect = send_bounded
        for i in range(4):
            await manager._queue_outbound(channel, OutboundMessage("websocket", str(i), "a"))
        extra = asyncio.create_task(manager._queue_outbound(
            channel, OutboundMessage("websocket", "extra", "a"),
        ))
        try:
            await wait_until(lambda: active == 2)
            assert not extra.done()
            assert len(manager._outbound_tasks) == 4
            extra.cancel()
            await asyncio.gather(extra, return_exceptions=True)
            await manager._cancel_outbound()
            assert peak == 2
            assert active == 0
            assert not manager._outbound_tasks
            assert not manager._outbound_tails
            for i in range(4):
                await asyncio.wait_for(manager._queue_outbound(
                    channel, OutboundMessage("websocket", str(i), "b"),
                ), 2)
        finally:
            extra.cancel()
            await asyncio.gather(extra, return_exceptions=True)
            await manager._cancel_outbound()

    # Stopping a single channel cancels only its sends before stopping its runtime.
    manager, channel = make_manager()
    active_ev = asyncio.Event()
    cancelled_ev = asyncio.Event()

    async def send_hold(msg):
        active_ev.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled_ev.set()

    async def stop_check():
        assert cancelled_ev.is_set()

    channel.send.side_effect = send_hold
    channel.stop.side_effect = stop_check
    other = MagicMock(spec=BaseChannel)
    other.send = AsyncMock()
    manager.channels["other"] = other
    await manager._queue_outbound(channel, OutboundMessage("websocket", "a", "1"))
    await asyncio.wait_for(active_ev.wait(), 2)
    await manager._stop_channel("websocket")
    await manager._queue_outbound(other, OutboundMessage("other", "b", "2"))
    await wait_until(lambda: not manager._outbound_tasks)
    other.send.assert_awaited_once()
    assert not manager._outbound_tails

    # Dispatcher shutdown cleans both active and waiting destination tasks.
    manager, channel = make_manager()
    active_ev = asyncio.Event()
    cancelled_ev = asyncio.Event()

    async def send_shutdown(msg):
        active_ev.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled_ev.set()

    channel.send.side_effect = send_shutdown
    manager._dispatch_task = asyncio.create_task(manager._dispatch_outbound())
    try:
        for content in ("one", "two", "three"):
            await manager.bus.publish_outbound(OutboundMessage("websocket", "chat", content))
        await asyncio.wait_for(active_ev.wait(), 2)
        await wait_until(lambda: len(manager._outbound_tasks) == 3)
    finally:
        await manager.stop_all()
    assert cancelled_ev.is_set()
    channel.send.assert_awaited_once()
    assert not manager._outbound_tasks
    assert not manager._outbound_tails


async def test_restart_notice_deadline_enforcement_and_submitted_send_completion(tmp_path):
    from nanobot.utils.restart import RestartNotice

    # Restart notice does not outwait send permit deadline when slots are saturated.
    deadline_dir = tmp_path / "deadline"
    deadline_dir.mkdir()
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    manager = ChannelManager(config, MessageBus(), config_path=deadline_dir / "config.json")
    channel = MagicMock(spec=BaseChannel, is_running=True)
    active = 0
    release = asyncio.Event()
    notices = []

    async def send_notice(msg):
        nonlocal active
        if msg.chat_id == "notice":
            notices.append(msg)
            return
        active += 1
        try:
            await release.wait()
        finally:
            active -= 1

    channel.send = AsyncMock(side_effect=send_notice)
    channel.send_command_result = AsyncMock(side_effect=send_notice)
    manager.channels["probe"] = channel
    try:
        for i in range(manager_module._OUTBOUND_CONCURRENCY):
            await manager._queue_outbound(channel, OutboundMessage("probe", str(i), "blocked"))
        await wait_until(lambda: active == manager_module._OUTBOUND_CONCURRENCY)
        await asyncio.wait_for(manager._send_restart_notice_when_started(
            RestartNotice(channel="probe", chat_id="notice", started_at_raw=""), timeout_s=0.05,
        ), 1)
        assert notices == []
        assert active == manager_module._OUTBOUND_CONCURRENCY
    finally:
        await manager._cancel_outbound()
    assert active == 0
    assert manager._outbound_sends._value == manager_module._OUTBOUND_CONCURRENCY

    # Restart notice deadline does not cancel a send that has already been submitted.
    submitted_dir = tmp_path / "submitted"
    submitted_dir.mkdir()
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    manager = ChannelManager(config, MessageBus(), config_path=submitted_dir / "config.json")
    started = asyncio.Event()
    release = asyncio.Event()

    async def send_submitted(msg):
        started.set()
        await release.wait()

    channel = MagicMock(spec=BaseChannel, is_running=True, send_command_result=AsyncMock(side_effect=send_submitted))
    manager.channels["probe"] = channel
    task = asyncio.create_task(manager._send_restart_notice_when_started(
        RestartNotice(channel="probe", chat_id="notice", started_at_raw=""), timeout_s=0.05,
    ))
    try:
        await asyncio.wait_for(started.wait(), 1)
        try:
            await asyncio.wait_for(asyncio.shield(task), 0.1)
        except TimeoutError:
            pass
        assert not task.done()
        release.set()
        await asyncio.wait_for(task, 1)
        channel.send_command_result.assert_awaited_once()
        assert manager._outbound_sends._value == manager_module._OUTBOUND_CONCURRENCY
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
