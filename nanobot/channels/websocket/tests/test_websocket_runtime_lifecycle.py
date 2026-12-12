from __future__ import annotations

import asyncio
import errno
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel
from nanobot.pairing.events import PairingChanged


class _FakeSocket:
    def __init__(self) -> None:
        self.open = True

    def fileno(self) -> int:
        return 1 if self.open else -1

    def getsockopt(self, _level: int, _option: int) -> int:
        return int(self.open)


class _FakeServer:
    def __init__(self) -> None:
        self.socket = _FakeSocket()
        self.closed = False

    @property
    def sockets(self) -> tuple[_FakeSocket, ...]:
        return (self.socket,)

    def is_serving(self) -> bool:
        return not self.closed

    def close(self) -> None:
        self.closed = True
        self.socket.open = False

    async def wait_closed(self) -> None:
        return None


def _channel() -> WebSocketChannel:
    gateway = MagicMock()
    gateway.session_manager = None
    gateway.transcripts.initialize = AsyncMock()
    gateway.http.settings_routes.close = AsyncMock()
    gateway.http.remote_instances.close = AsyncMock()
    return WebSocketChannel(
        {"enabled": True, "allowFrom": ["*"]},
        MessageBus(),
        gateway=gateway,
    )


@pytest.mark.asyncio
async def test_websocket_does_not_report_running_before_bind_succeeds(monkeypatch) -> None:
    channel = _channel()
    channel.logger = MagicMock()
    bind_error = OSError(errno.EADDRINUSE, "address already in use")

    async def fail_bind(*_args, **_kwargs):
        raise bind_error

    monkeypatch.setattr("nanobot.channels.websocket.runtime.serve", fail_bind)

    with pytest.raises(OSError) as exc_info:
        await channel.start()

    assert exc_info.value is bind_error
    assert channel.is_running is False
    await channel.bus.publish(PairingChanged())
    assert channel.bus.outbound_size == 0
    assert not any(
        call.args and call.args[0] == "WebSocket server listening on {}"
        for call in channel.logger.info.call_args_list
    )


@pytest.mark.asyncio
async def test_websocket_restarts_only_its_listener_after_serving_socket_is_lost(
    monkeypatch,
) -> None:
    channel = _channel()
    first = _FakeServer()
    second = _FakeServer()
    servers = iter((first, second))
    bind_count = 0
    rebound = asyncio.Event()

    async def bind(*_args, **_kwargs):
        nonlocal bind_count
        bind_count += 1
        server = next(servers)
        if bind_count == 2:
            rebound.set()
        return server

    monkeypatch.setattr("nanobot.channels.websocket.runtime.serve", bind)
    monkeypatch.setattr(
        "nanobot.channels.websocket.runtime._LISTENER_CHECK_INTERVAL_S",
        0.01,
    )
    monkeypatch.setattr(
        "nanobot.channels.websocket.runtime._LISTENER_RESTART_BACKOFF_S",
        (0.05,),
    )

    start_task = asyncio.create_task(channel.start())
    try:
        for _ in range(20):
            if channel.is_running:
                break
            await asyncio.sleep(0)
        assert channel.is_running is True
        await channel.bus.publish(PairingChanged())
        notification = await channel.bus.consume_outbound()
        assert notification.channel == "websocket" and notification.chat_id == "*"
        assert isinstance(notification.event, PairingChanged)

        first.socket.open = False
        for _ in range(50):
            if not channel.is_running:
                break
            await asyncio.sleep(0.005)

        assert channel.is_running is False
        assert bind_count == 1
        await asyncio.wait_for(rebound.wait(), timeout=1)
        assert channel.is_running is True
        assert first.closed is True
    finally:
        await channel.stop()
        await start_task

    assert second.closed is True
    await channel.bus.publish(PairingChanged())
    assert channel.bus.outbound_size == 0


@pytest.mark.asyncio
async def test_websocket_start_cancellation_closes_listener_and_waits_for_active_uploads(
    tmp_path, monkeypatch,
) -> None:
    from nanobot.channels.websocket import runtime as ws_runtime
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.webui.gateway_services import build_gateway_services

    # 1. Direct cancellation of start() waits for runner() to finish closing the server and resetting state.
    channel = _channel()
    close_finished = False

    class _SlowCloseServer(_FakeServer):
        async def wait_closed(self) -> None:
            nonlocal close_finished
            await asyncio.sleep(0.05)
            close_finished = True

    server = _SlowCloseServer()

    async def bind(*_args, **_kwargs):
        return server

    monkeypatch.setattr("nanobot.channels.websocket.runtime.serve", bind)
    start_task = asyncio.create_task(channel.start())
    for _ in range(20):
        if channel.is_running:
            break
        await asyncio.sleep(0)
    assert channel.is_running is True
    runner_task = channel._server_task
    assert runner_task is not None

    start_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(start_task, timeout=2)

    assert server.closed is True
    assert close_finished is True
    assert runner_task.done()
    assert channel._server_task is None
    assert channel.is_running is False

    # 2. Lingering active upload after bounded bridge.shutdown() does not mask CancelledError or skip reset.
    bus2 = MessageBus()
    config2 = WebSocketConfig(enabled=True, allow_from=["*"], websocket_requires_token=False)
    gateway2 = build_gateway_services(
        config=config2, bus=bus2, session_manager=None, static_dist_path=None,
        workspace_path=tmp_path / "active_upload", default_restrict_to_workspace=False,
        runtime_model_name=None, runtime_surface="browser", runtime_capabilities_overrides=None,
    )
    channel2 = WebSocketChannel(config2.model_dump(), bus2, gateway=gateway2)
    server2 = _FakeServer()
    orig_bridge_cls = ws_runtime.BinaryHTTPBridge
    shutdown_called = False

    class _LingeringUploadBridge(orig_bridge_cls):
        def __init__(self, handler) -> None:
            super().__init__(handler)
            channel2._uploads.store._active = 1

        async def shutdown(self) -> None:
            nonlocal shutdown_called
            await asyncio.sleep(0.02)
            shutdown_called = True
            await super().shutdown()

    async def bind2(*_args, **_kwargs):
        return server2

    monkeypatch.setattr("nanobot.channels.websocket.runtime.serve", bind2)
    monkeypatch.setattr("nanobot.channels.websocket.runtime.BinaryHTTPBridge", _LingeringUploadBridge)
    start_task2 = asyncio.create_task(channel2.start())
    for _ in range(20):
        if channel2.is_running:
            break
        await asyncio.sleep(0)
    assert channel2.is_running is True
    assert channel2._uploads.store._active == 1

    start_task2.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(start_task2, timeout=2)

    assert server2.closed is True
    assert shutdown_called is True
    assert channel2._server_task is None
    assert channel2.is_running is False


@pytest.mark.asyncio
async def test_websocket_stop_and_cleanup_tolerate_paused_admission_for_temporary_chats(
    tmp_path, monkeypatch,
) -> None:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.session.manager import SessionManager
    from nanobot.session.webui_turns import (
        latest_live_websocket_turn,
        register_queued_websocket_turn_if_idle,
    )
    from nanobot.webui.gateway_services import build_gateway_services

    class _FakeConn:
        remote_address = None

        def __init__(self) -> None:
            self.sent: list[str] = []

        async def send(self, raw: str) -> None:
            self.sent.append(raw)

    # 1. channel.stop() with paused admission cleans up temporary chat, all connections, server_task, and commands.
    bus = MessageBus()
    sessions = SessionManager(tmp_path / "stop_case")
    config = WebSocketConfig(enabled=True, allow_from=["*"], websocket_requires_token=False)
    gateway = build_gateway_services(
        config=config, bus=bus, session_manager=sessions, static_dist_path=None,
        workspace_path=tmp_path / "stop_case", default_restrict_to_workspace=False,
        runtime_model_name=None, runtime_surface="browser", runtime_capabilities_overrides=None,
    )
    channel = WebSocketChannel(config.model_dump(), bus, gateway=gateway)
    server = _FakeServer()

    async def bind(*_args, **_kwargs):
        return server

    monkeypatch.setattr("nanobot.channels.websocket.runtime.serve", bind)
    start_task = asyncio.create_task(channel.start())
    try:
        for _ in range(20):
            if channel.is_running:
                break
            await asyncio.sleep(0)
        assert channel.is_running is True

        conn1, conn2 = _FakeConn(), _FakeConn()
        channel._webui_connections.update({conn1, conn2})
        channel._register_connection_outbound(conn1)
        channel._register_connection_outbound(conn2)
        await channel._dispatch_envelope(conn1, "webui-1", {"type": "new_temporary_chat"})
        temp_chat_id = next(iter(gateway.temporary_chats.chat_ids_for_owner(conn1)))
        assert register_queued_websocket_turn_if_idle(temp_chat_id, "temp-turn") is not None
        close_commands = AsyncMock(wraps=channel._commands.close)
        monkeypatch.setattr(channel._commands, "close", close_commands)

        with bus.admission.pause_if_idle(lambda: False):
            await channel.stop()
        await asyncio.wait_for(start_task, timeout=2)

        assert server.closed is True
        assert not channel._connection_outbound
        assert latest_live_websocket_turn(temp_chat_id) is None
        assert not gateway.temporary_chats.chat_ids_for_owner(conn1)
        assert await sessions.state.read(f"websocket:{temp_chat_id}") is None
        close_commands.assert_awaited_once()
    finally:
        if not start_task.done():
            start_task.cancel()
            await asyncio.gather(start_task, return_exceptions=True)
        await sessions.state.aclose()

    # 2. _cleanup_connection() directly under paused admission also succeeds cleanly.
    bus2 = MessageBus()
    sessions2 = SessionManager(tmp_path / "cleanup_case")
    gateway2 = build_gateway_services(
        config=config, bus=bus2, session_manager=sessions2, static_dist_path=None,
        workspace_path=tmp_path / "cleanup_case", default_restrict_to_workspace=False,
        runtime_model_name=None, runtime_surface="browser", runtime_capabilities_overrides=None,
    )
    channel2 = WebSocketChannel(config.model_dump(), bus2, gateway=gateway2)
    try:
        conn = _FakeConn()
        channel2._webui_connections.add(conn)
        channel2._register_connection_outbound(conn)
        await channel2._dispatch_envelope(conn, "webui-2", {"type": "new_temporary_chat"})
        temp_id2 = next(iter(gateway2.temporary_chats.chat_ids_for_owner(conn)))
        assert register_queued_websocket_turn_if_idle(temp_id2, "temp-turn-2") is not None

        with bus2.admission.pause_if_idle(lambda: False):
            await channel2._cleanup_connection(conn)

        assert latest_live_websocket_turn(temp_id2) is None
        assert not gateway2.temporary_chats.chat_ids_for_owner(conn)
        assert conn not in channel2._connection_outbound
        assert await sessions2.state.read(f"websocket:{temp_id2}") is None
    finally:
        await channel2.stop()
        await sessions2.state.aclose()
