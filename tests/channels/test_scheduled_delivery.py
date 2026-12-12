import asyncio
import json
import os
import sqlite3
import subprocess
from functools import partial
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.cron import CronTool
from nanobot.agent.tools.message import MessageTool
from nanobot.bus.delivery import (
    DELIVERY_RUN_META,
    ChannelNotReadyError,
    DeliveryRejectedError,
    DeliveryRequest,
)
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels import outbox as outbox_module
from nanobot.channels.base import BaseChannel
from nanobot.channels.manager import ChannelManager
from nanobot.channels.outbox import DeliveryOutbox
from nanobot.channels.registry import load_channel_plugin
from nanobot.channels.whatsapp.runtime import WhatsAppChannel
from nanobot.config.schema import Config
from nanobot.cron.bound_runner import run_bound_cron_job
from nanobot.cron.service import CronService
from nanobot.cron.types import CronSchedule
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.runtime_admission import RuntimeBusyError, RuntimeMaintenanceError
from nanobot.session.manager import SessionManager


def rows(outbox):
    with sqlite3.connect(outbox.path) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute("SELECT * FROM deliveries ORDER BY created")]


def make_manager(tmp_path, sessions=None):
    config = Config.model_validate({"channels": {
        "websocket": {"enabled": False}, "sendProgress": False, "sendToolHints": False,
    }})
    bus = MessageBus()
    manager = ChannelManager(config, bus, config_path=tmp_path / "config.json", session_manager=sessions)
    return manager


def message(channel="whatsapp", content="result", generation=None):
    return OutboundMessage(channel, "synthetic", content,
                           delivery=DeliveryRequest("run-1", "whatsapp:synthetic", generation))


async def drain(manager):
    async with asyncio.timeout(5):
        while manager.bus.outbound_size or manager._outbound_tasks:
            await asyncio.sleep(0.01)


async def test_gateway_parking_and_recovery_busy_admission(tmp_path, monkeypatch):
    # Parked gateway neither initializes nor records scheduled delivery
    c1 = tmp_path / "parked"
    c1.mkdir()
    manager = make_manager(c1)
    try:
        with manager.bus.admission.pause_before_start():
            manager._dispatch_task = asyncio.create_task(manager._dispatch_outbound())
            await asyncio.sleep(0)
            assert not manager._outbox.path.exists()
            with pytest.raises(RuntimeMaintenanceError):
                await manager.bus.publish_outbound(message())
            with pytest.raises(RuntimeMaintenanceError):
                await manager._recover_scheduled()
            assert not manager._outbox.path.exists()
            assert manager.bus.outbound_size == 0
        await manager.bus.publish_outbound(message())
        assert manager._outbox.path.exists()
    finally:
        await manager.stop_all()

    # Scheduled recovery remains busy while waiting for a send slot
    c2 = tmp_path / "busy_slot"
    c2.mkdir()
    manager2 = make_manager(c2)
    channel = MagicMock(spec=BaseChannel, send=AsyncMock(), stop=AsyncMock())
    channel.has_pending_delivery = False
    manager2.channels["whatsapp"] = channel
    manager2._outbox.record(message())
    manager2._outbound_slots = asyncio.Semaphore(0)
    queued = asyncio.Event()
    queue = manager2._queue_outbound

    async def wait_for_slot(ch, msg):
        queued.set()
        await queue(ch, msg)

    with monkeypatch.context() as mp:
        mp.setattr(manager2, "_queue_outbound", wait_for_slot)
        recovery = asyncio.create_task(manager2._recover_scheduled())
        try:
            await asyncio.wait_for(queued.wait(), 2)
            assert not manager2._outbound_tasks
            with pytest.raises(RuntimeBusyError):
                with manager2.bus.admission.pause_if_idle(lambda: False):
                    pytest.fail("Durable recovery was admitted during maintenance")
            manager2._outbound_slots.release()
            await asyncio.wait_for(recovery, 2)
            await drain(manager2)
            channel.send.assert_awaited_once()
            assert rows(manager2._outbox)[0]["status"] == "sent"
        finally:
            recovery.cancel()
            await asyncio.gather(recovery, return_exceptions=True)
            await manager2.stop_all()


async def test_cron_offline_restart_and_reconnect_do_not_rerun_model(tmp_path, monkeypatch):
    cases = [
        ("final", False, "whatsapp"),
        ("message_tool", False, "whatsapp"),
        ("message_tool", True, "whatsapp"),
        ("message_tool", False, "websocket"),
        ("empty_final", False, "whatsapp"),
        ("billing", False, "whatsapp"),
    ]
    for idx, (reply_kind, one_shot, origin) in enumerate(cases):
        case_dir = tmp_path / f"case_{idx}_{reply_kind}_{one_shot}_{origin}"
        case_dir.mkdir()
        legacy_message = reply_kind == "message_tool"
        expected = {
            "empty_final": "The model reached its output limit before returning a final answer.",
            "billing": "The model provider has no quota available. Check the provider account's billing and try again.",
        }.get(reply_kind, "Diagnostic result")
        with monkeypatch.context() as mp:
            mp.setattr(outbox_module, "RETRY_SECONDS", 0)
            workspace = case_dir / "workspace"
            workspace.mkdir()
            sessions = SessionManager(workspace, sessions_root=case_dir / "sessions")
            manager = make_manager(case_dir, sessions)
            bus = manager.bus
            cron = CronService(case_dir / "cron" / "jobs.json")
            provider = MagicMock(aclose=AsyncMock())
            provider.get_default_model.return_value = "offline-test-model"
            provider.generation = GenerationSettings(max_tokens=100)
            provider.can_resume_conversation_state.return_value = False
            provider.estimate_prompt_tokens.return_value = (100, "test")
            calls = []

            async def reply(**kwargs):
                calls.append(kwargs)
                if reply_kind == "empty_final":
                    return LLMResponse(content="", finish_reason="length")
                if reply_kind == "billing":
                    return LLMResponse(content="Private provider account details", finish_reason="error", error_status_code=402)
                if legacy_message and len(calls) == 1:
                    arguments = {"content": "Diagnostic result"}
                    if origin == "websocket":
                        arguments.update(channel="whatsapp", chat_id="synthetic")
                    return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                        id="send", name="message", arguments=arguments,
                    )], finish_reason="tool_calls")
                return LLMResponse(content="Diagnostic result")

            provider.chat_stream_with_retry = reply
            agent = make_agent_loop(bus=bus, provider=provider, workspace=workspace,
                                    model="offline-test-model", session_manager=sessions,
                                    tools_config=manager.config.tools, cron_service=cron)
            cron.on_job = partial(run_bound_cron_job, agent=agent, cron=cron)
            channel = WhatsAppChannel({}, bus)
            channel.send_progress = False
            channel.send_tool_hints = False
            channel._client = MagicMock(send_message=AsyncMock())
            channel._connected = False
            mp.setattr(channel, "_build_jid", lambda value: value)
            mp.setattr(channel, "stop", AsyncMock())
            manager.channels["whatsapp"] = channel
            if origin == "websocket":
                manager.channels["websocket"] = MagicMock(spec=BaseChannel, send=AsyncMock(), stop=AsyncMock())
            manager._dispatch_task = asyncio.create_task(manager._dispatch_outbound())
            schedule = CronSchedule(kind="at", at_ms=4102444800000) if one_shot else CronSchedule(kind="every", every_ms=86400000)
            if origin == "websocket":
                with request_context(RequestContext("websocket", "source", session_key="websocket:source",
                                                    metadata={"webui": True, "_wants_stream": True})):
                    await CronTool(cron).execute(action="add", name="Reminder", every_seconds=86400,
                                                 message="Use message to send Diagnostic result to whatsapp:synthetic")
                job = cron.list_jobs()[0]
                assert job.payload.session_key == "websocket:source"
                assert job.payload.origin_channel == "websocket"
            else:
                job = cron.add_job("Reminder", schedule,
                                   "Use message to send Diagnostic result" if legacy_message else "Return Diagnostic result",
                                   deliver=True, channel="whatsapp", to="synthetic", delete_after_run=one_shot,
                                   channel_meta={"_wants_stream": True})

            def whatsapp_rows():
                return [row for row in rows(manager._outbox) if row["channel"] == "whatsapp"]

            try:
                assert await asyncio.wait_for(cron.run_job(job.id), 15)
                await drain(manager)
                if one_shot:
                    assert cron.list_jobs() == []
                else:
                    state = cron.list_jobs()[0].state
                    if reply_kind in {"empty_final", "billing"}:
                        assert state.last_status == "error"
                        assert state.last_error == ("billing" if reply_kind == "billing" else "empty_final_response_length")
                        record, = (case_dir / "cron" / "runs").glob("*.json")
                        audit = json.loads(record.read_text(encoding="utf-8"))
                        assert (audit["status"], audit["error"], audit["run_id"]) == (
                            "error", state.last_error, state.run_history[-1].run_id,
                        )
                    else:
                        assert state.last_status == "ok"
                assert len(whatsapp_rows()) == 1
                assert whatsapp_rows()[0]["status"] == "pending"
                saved = json.loads(whatsapp_rows()[0]["payload"])
                assert saved["content"] == expected
                assert saved["delivery"]["run_id"] == whatsapp_rows()[0]["run_id"]
                assert saved["delivery"]["session_generation"]
                if origin == "websocket":
                    assert saved["delivery"]["session_key"] == "websocket:source"
                    assert saved["metadata"] == {}
                channel._client.send_message.assert_not_called()
                count = len(calls)
                if reply_kind != "empty_final":
                    assert count == (2 if legacy_message else 1)
                assert DELIVERY_RUN_META not in json.dumps(calls[0]["messages"])
                assert "Diagnostic result" not in calls[0]["messages"][0]["content"]
                await manager.stop_all()
                manager = make_manager(case_dir, sessions)
                manager.channels["whatsapp"] = channel
                channel._connected = True
                await manager._recover_scheduled()
                await drain(manager)
                channel._client.send_message.assert_awaited_once_with("synthetic", expected)
                assert whatsapp_rows()[0]["status"] == "sent"
                assert whatsapp_rows()[0]["payload"] is None
                again = make_manager(case_dir, sessions)
                again.channels["whatsapp"] = channel
                await again._recover_scheduled()
                assert channel._client.send_message.await_count == 1
                assert len(calls) == count
                old_jobs = CronService(cron.store_path).list_jobs()
                assert old_jobs == [] if one_shot else old_jobs[0].payload.message == job.payload.message
            finally:
                await manager.stop_all()
                cron.stop()
                await agent.aclose()


async def test_outbox_delivery_semantics_ordering_bounds_and_recovery(tmp_path, monkeypatch):
    # Uncertain attempts (timeout / cancellation) are marked unknown and not replayed
    for idx, failure in enumerate((TimeoutError("response lost"), asyncio.CancelledError())):
        c_dir = tmp_path / f"uncertain_{idx}"
        c_dir.mkdir()
        manager = make_manager(c_dir)
        channel = MagicMock(spec=BaseChannel)
        channel.send = AsyncMock(side_effect=failure)
        msg = message()
        await manager.bus.publish_outbound(msg)
        if isinstance(failure, asyncio.CancelledError):
            with pytest.raises(asyncio.CancelledError):
                await manager._send_scheduled(channel, msg)
        else:
            await manager._send_scheduled(channel, msg)
        assert rows(manager._outbox)[0]["status"] == "unknown"
        assert DeliveryOutbox(manager._outbox.path).ready() == []
        channel.send.assert_awaited_once()

    # Legacy broadcast has independent targets and strips foreign thread metadata
    c_bcast = tmp_path / "broadcast"
    c_bcast.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(outbox_module, "RETRY_SECONDS", 0)
        manager = make_manager(c_bcast)
        tool = MessageTool(send_callback=manager.bus.publish_outbound, workspace=c_bcast)
        with request_context(RequestContext(
            "telegram", "source", session_key="telegram:source", metadata={
                DELIVERY_RUN_META: "run-1", "message_thread_id": 42, "message_id": "parent",
            },
        )):
            for ch in ("slack", "whatsapp"):
                assert str(await tool.execute(content="result", channel=ch, chat_id="target")).startswith("Message queued")
        messages = [manager.bus.outbound.get_nowait() for _ in range(2)]
        assert all(msg.metadata == {} for msg in messages)
        assert len({msg.delivery_id for msg in messages}) == 2
        healthy = MagicMock(spec=BaseChannel, send=AsyncMock())
        offline = MagicMock(spec=BaseChannel, send=AsyncMock(side_effect=ChannelNotReadyError()))
        await manager._send_scheduled(healthy, messages[0])
        await manager._send_scheduled(offline, messages[1])
        assert [row["status"] for row in rows(manager._outbox)] == ["sent", "pending"]
        assert [msg.channel for msg in manager._outbox.ready()] == ["whatsapp"]

    # Queue acceptance survives restart while inflight becomes unknown
    c_restart = tmp_path / "restart"
    c_restart.mkdir()
    manager = make_manager(c_restart)
    pending, inflight = message(), message(content="second")
    pending.sent = asyncio.get_running_loop().create_future()
    inflight.chat_id = "other-destination"
    await manager.bus.publish_outbound(pending)
    await manager.bus.publish_outbound(inflight)
    assert manager._outbox.claim(inflight)
    restarted = DeliveryOutbox(manager._outbox.path)
    [restored] = restarted.ready()
    assert restored.delivery_id == pending.delivery_id
    assert restored.sent is None and not pending.sent.done()
    assert [row["status"] for row in rows(restarted)] == ["pending", "unknown"]

    # Queue bounds, expiry, file mode, and untracked events
    c_bounds = tmp_path / "bounds"
    c_bounds.mkdir()
    with monkeypatch.context() as mp:
        manager = make_manager(c_bounds)
        mp.setattr(outbox_module, "MAX_PENDING", 1)
        event = message()
        event.event = ProgressEvent(tool_hint=True)
        await manager.bus.publish_outbound(event)
        await manager.bus.publish_outbound(OutboundMessage("slack", "synthetic", "ordinary reply"))
        assert not manager._outbox.path.exists()
        first = message()
        await manager.bus.publish_outbound(first)
        with pytest.raises(RuntimeError, match="queue is full"):
            await manager.bus.publish_outbound(message(content="second"))
        with pytest.raises(ValueError, match="1 MiB"):
            await manager.bus.publish_outbound(message(content="a" * (1024 * 1024)))
        mp.setattr(outbox_module, "MAX_AGE_SECONDS", 0)
        assert manager._outbox.ready() == []
        assert rows(manager._outbox)[0]["error"] == "expired"
        assert not manager._outbox.claim(first)
        if os.name != "nt":
            assert manager._outbox.path.stat().st_mode & 0o777 == 0o600

    # Recovery preserves per-destination order without blocking other chats
    c_order = tmp_path / "order"
    c_order.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(outbox_module, "RETRY_SECONDS", 0)
        manager = make_manager(c_order)
        first, second, other = message(content="first"), message(content="second"), message(content="other")
        other.chat_id = "another-chat"
        for msg in (first, second, other):
            await manager.bus.publish_outbound(msg)
            await manager.bus.consume_outbound()
        channel = MagicMock(spec=BaseChannel, send=AsyncMock(side_effect=ChannelNotReadyError()))
        await manager._send_scheduled(channel, first)
        channel.send.side_effect = None
        await manager._send_scheduled(channel, second)
        await manager._send_scheduled(channel, other)
        assert [call.args[0].content for call in channel.send.await_args_list] == ["first", "other"]
        manager.channels["whatsapp"] = channel
        await manager._recover_scheduled()
        await drain(manager)
        assert [call.args[0].content for call in channel.send.await_args_list] == ["first", "other", "first", "second"]
        manager._outbox.finish(first, "failed", "channel_disabled")
        assert all(row["status"] == "sent" for row in rows(manager._outbox))

    # Relocated instance finds queue and disabled channel fails safely
    original = tmp_path / "original"
    manager = make_manager(original)
    await manager.bus.publish_outbound(message())
    moved = tmp_path / "moved"
    original.rename(moved)
    restarted_mgr = make_manager(moved)
    await restarted_mgr._recover_scheduled()
    assert rows(restarted_mgr._outbox)[0]["error"] == "channel_disabled"
    assert not original.exists()


async def test_scheduled_delivery_security_invariants_and_unavailable_adapters(tmp_path, monkeypatch):
    # Pending result cannot send after source session is deleted or reset
    for operation in ("delete", "reset"):
        case_dir = tmp_path / f"session_{operation}"
        case_dir.mkdir()
        workspace = case_dir / "workspace"
        workspace.mkdir()
        sessions = SessionManager(workspace, sessions_root=case_dir / "sessions")
        session = await sessions.state.get("whatsapp:synthetic")
        manager = make_manager(case_dir, sessions)
        channel = MagicMock(spec=BaseChannel, send=AsyncMock())
        msg = message(generation=session.generation)
        try:
            await manager.bus.publish_outbound(msg)
            await getattr(sessions.state, operation)(session.key)
            await manager._send_scheduled(channel, msg)
            channel.send.assert_not_called()
            assert rows(manager._outbox)[0]["error"] == "session_replaced", operation
        finally:
            await sessions.state.aclose()

    # Recovery rechecks attachment workspace boundary (junction/symlink escape)
    c_attach = tmp_path / "attachment_boundary"
    c_attach.mkdir()
    workspace = c_attach / "workspace"
    workspace.mkdir()
    sessions = SessionManager(workspace, sessions_root=c_attach / "sessions")
    session = await sessions.state.get("whatsapp:synthetic")
    manager = make_manager(c_attach, sessions)
    manager.config.agents.defaults.workspace = str(workspace)
    manager.config.tools.restrict_to_workspace = True
    reports = workspace / "reports"
    reports.mkdir()
    attachment = reports / "report.txt"
    attachment.write_text("report")
    msg = message(generation=session.generation)
    msg.media = [str(attachment)]
    channel = MagicMock(spec=BaseChannel, send=AsyncMock())
    try:
        await manager.bus.publish_outbound(msg)
        attachment.unlink()
        reports.rmdir()
        private = c_attach / "private"
        private.mkdir()
        (private / "report.txt").write_text("not authorized")
        if os.name == "nt":
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(reports), str(private)],
                check=True, capture_output=True,
            )
        else:
            reports.symlink_to(private, target_is_directory=True)
        await manager._send_scheduled(channel, msg)
        channel.send.assert_not_called()
        assert rows(manager._outbox)[0]["error"] == "attachment_access_denied"
    finally:
        await sessions.state.aclose()

    # Every unavailable channel adapter raises ChannelNotReadyError or DeliveryRejectedError
    adapter_names = (
        "whatsapp", "telegram", "discord", "slack", "matrix", "mattermost", "feishu",
        "qq", "wecom", "weixin", "napcat", "msteams", "linear", "signal", "dingtalk",
        "mochat", "email",
    )
    for name in adapter_names:
        with monkeypatch.context() as mp:
            cls = load_channel_plugin(name).load_channel_class()
            ch = cls(cls.default_config(), MessageBus())
            if name == "dingtalk":
                mp.setattr(ch, "_get_access_token", AsyncMock(return_value=None))
            with pytest.raises((ChannelNotReadyError, DeliveryRejectedError)):
                await ch.send(OutboundMessage(name, "synthetic", "result"))


async def test_scheduled_delivery_enforces_sandbox_workspace_boundary_for_media(tmp_path):
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    secret = outside / "secret.txt"
    secret.write_text("host secret", encoding="utf-8")

    sessions = SessionManager(workspace, sessions_root=tmp_path / "sessions")
    session = await sessions.state.get("whatsapp:synthetic")
    manager = make_manager(tmp_path, sessions)
    manager.config.agents.defaults.workspace = str(workspace)
    manager.config.tools.restrict_to_workspace = False
    manager.config.tools.exec.sandbox = "bwrap"

    msg = message(generation=session.generation)
    msg.media = [str(secret)]
    channel = MagicMock(spec=BaseChannel, send=AsyncMock())
    try:
        await manager.bus.publish_outbound(msg)
        await manager._send_scheduled(channel, msg)
        channel.send.assert_not_called()
        assert rows(manager._outbox)[0]["error"] == "attachment_access_denied"
    finally:
        await sessions.state.aclose()
