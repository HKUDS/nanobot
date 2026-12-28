from __future__ import annotations

import asyncio
import errno
import json
import socket
from collections.abc import Callable
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from websockets.asyncio.server import ServerConnection
from websockets.datastructures import Headers
from websockets.http11 import Request, Response

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    GoalStatusEvent,
    ProgressEvent,
    StreamDeltaEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket import runtime as ws_runtime
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig, _parse_envelope
from nanobot.pairing.events import PairingChanged
from nanobot.session.webui_turns import (
    clear_websocket_turns,
    register_queued_websocket_turn_if_idle,
    websocket_turn_wall_started_at,
)
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.outbound_delivery import WebUIOutboundDelivery
from nanobot.webui.session_identity import is_valid_webui_chat_id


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
@pytest.mark.parametrize("listener_exits_first", [False, True])
async def test_websocket_restarts_only_its_listener_after_serving_socket_is_lost(
    boundary_channel, monkeypatch, listener_exits_first,
) -> None:
    channel = boundary_channel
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

    started = asyncio.Event()

    async def mutate(*_args):
        started.set()
        await asyncio.Event().wait()

    routes = channel.gateway.http.settings_routes
    close = AsyncMock(wraps=routes.close)
    monkeypatch.setattr(routes, "close", close)
    monkeypatch.setattr(channel.gateway.http, "dispatch_webui_mutation", mutate)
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

        connection = AsyncMock()
        channel._webui_connections.add(connection)
        await channel._dispatch_envelope(connection, "client-1", {
            "type": "webui_request", "request_id": "run", "action": "automation.run",
            "payload": {"id": "daily-summary"},
        })
        await asyncio.wait_for(started.wait(), timeout=1)
        commands = channel._commands
        operation = commands.request_operations["run"].task
        delivery = commands.request_tasks[connection, "run"]
        await channel._cleanup_connection(connection)
        assert not operation.done()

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
        if listener_exits_first:
            start_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await start_task
            assert channel._server_task is None
        assert not operation.done()
        close.assert_not_awaited()
    finally:
        await channel.stop()
        if not listener_exits_first:
            await start_task

    assert operation.cancelled()
    assert delivery.cancelled()
    assert not commands.request_tasks
    assert not commands.request_operations
    assert not commands.request_locks
    close.assert_awaited_once()
    await channel.stop()
    close.assert_awaited_once()
    assert second.closed is True
    await channel.bus.publish(PairingChanged())
    assert channel.bus.outbound_size == 0


class _StubSocket:
    def __init__(self, *, fileno: int, error: OSError | None = None, value: int = 1):
        self._fileno = fileno
        self._error = error
        self._value = value

    def fileno(self) -> int:
        return self._fileno

    def getsockopt(self, *_args: Any, **_kwargs: Any) -> int:
        if self._error is not None:
            raise self._error
        return self._value


class _StubServer:
    def __init__(self, sock: _StubSocket, *, serving: bool = True):
        self._sock = sock
        self._serving = serving

    @property
    def sockets(self) -> tuple[_StubSocket, ...]:
        return (self._sock,)

    def is_serving(self) -> bool:
        return self._serving


@pytest.fixture
def listening_socket() -> socket.socket:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    yield sock
    sock.close()


def test_real_listening_socket_is_accepting(listening_socket: socket.socket) -> None:
    assert WebSocketChannel._socket_is_accepting(listening_socket) is True


def test_closed_socket_is_not_accepting() -> None:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    sock.close()

    assert WebSocketChannel._socket_is_accepting(sock) is False


@pytest.mark.parametrize("unsupported_errno", [errno.ENOPROTOOPT, errno.EOPNOTSUPP])
def test_listener_health_uses_unsupported_sockopt_fallback(unsupported_errno: int) -> None:
    sock = _StubSocket(fileno=3, error=OSError(unsupported_errno, "Protocol not available"))
    server: Any = _StubServer(sock)

    assert WebSocketChannel._listener_is_serving(server) is True


def test_unexpected_oserror_propagates() -> None:
    sock = _StubSocket(fileno=3, error=OSError(errno.EBADF, "Bad file descriptor"))

    with pytest.raises(OSError) as excinfo:
        WebSocketChannel._socket_is_accepting(sock)

    assert excinfo.value.errno == errno.EBADF


def test_listener_health_rejects_invalid_socket_state() -> None:
    sock = _StubSocket(fileno=3, error=OSError(errno.EINVAL, "Invalid argument"))
    server: Any = _StubServer(sock)

    assert WebSocketChannel._listener_is_serving(server) is False


def test_unsupported_sockopt_still_rejects_dead_fd() -> None:
    sock = _StubSocket(fileno=-1, error=OSError(errno.ENOPROTOOPT, "Protocol not available"))

    assert WebSocketChannel._socket_is_accepting(sock) is False


@pytest.fixture
async def boundary_channel(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    config = ws_runtime.WebSocketConfig(allow_from=["client-1"], websocket_requires_token=False)
    bus = MessageBus()
    gateway = build_gateway_services(
        config=config,
        bus=bus,
        session_manager=None,
        static_dist_path=None,
        workspace_path=tmp_path,
        default_restrict_to_workspace=True,
        config_path=tmp_path / "config.json",
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    channel = ws_runtime.WebSocketChannel(config, bus, gateway=gateway)
    try:
        yield channel
    finally:
        async with asyncio.timeout(2):
            await channel.stop()
        assert channel._server_task is None
        assert not channel._connection_outbound
        assert not channel._outbound_retire_tasks
        assert not channel._commands.request_tasks


async def test_send_delegates_the_outbound_message_to_delivery(boundary_channel, monkeypatch):
    deliver = AsyncMock()
    hydrate = AsyncMock()
    monkeypatch.setattr(boundary_channel._outbound, "deliver", deliver)
    monkeypatch.setattr(boundary_channel._outbound, "hydrate", hydrate)
    msg = OutboundMessage(
        channel="websocket", chat_id="chat-1", content="hello", reply_to="m1",
        media=["/example/image.png"], metadata={"turn_id": "turn-1"},
    )

    await boundary_channel.send(msg)

    deliver.assert_awaited_once_with((msg,))
    hydrate.assert_not_awaited()


async def test_subscribe_hydration_delegates_the_requested_chat(boundary_channel, monkeypatch):
    hydrate = AsyncMock()
    deliver = AsyncMock()
    monkeypatch.setattr(boundary_channel._outbound, "hydrate", hydrate)
    monkeypatch.setattr(boundary_channel._outbound, "deliver", deliver)

    await boundary_channel._dispatch_envelope(
        AsyncMock(), "client-1", {"type": "attach", "chat_id": "chat-2"},
    )

    hydrate.assert_awaited_once_with("chat-2")
    deliver.assert_not_awaited()


@pytest.mark.parametrize(
    ("method", "args", "kwargs", "content", "event"),
    [
        ("send_delta", ("part",), {"stream_id": "s1"}, "part", StreamDeltaEvent(stream_id="s1")),
        ("send_delta", ("last",), {"stream_id": "s1", "stream_end": True, "resuming": True, "merge_next": True},
         "last", StreamEndEvent(stream_id="s1", resuming=True, merge_next=True)),
        ("send_reasoning_delta", ("plan",), {"stream_id": "r1"}, "plan",
         ProgressEvent(reasoning_delta=True, stream_id="r1")),
        ("send_reasoning_end", (), {"stream_id": "r1"}, "", ProgressEvent(reasoning_end=True, stream_id="r1")),
        ("send_file_edit_events", ([{"path": "a.py"}],), {}, "", ProgressEvent(file_edit_events=[{"path": "a.py"}])),
    ],
)
async def test_streaming_capabilities_use_the_same_delivery_owner(
    boundary_channel, monkeypatch, method, args, kwargs, content, event,
):
    deliver = AsyncMock()
    monkeypatch.setattr(boundary_channel._outbound, "deliver", deliver)
    metadata = {"webui_turn_id": "turn-1"}

    await getattr(boundary_channel, method)("chat-1", *args, metadata=metadata, **kwargs)

    message = OutboundMessage("websocket", "chat-1", content, metadata=metadata, event=event)
    deliver.assert_awaited_once_with((message,))


async def test_envelope_delegates_connection_client_and_payload_to_application(
    boundary_channel, monkeypatch,
):
    dispatch = AsyncMock()
    monkeypatch.setattr(boundary_channel._commands, "dispatch", dispatch)
    connection = AsyncMock()
    envelope = {"type": "subscribe", "chat_id": "chat-2"}

    await boundary_channel._dispatch_envelope(connection, "client-1", envelope)

    dispatch.assert_awaited_once_with(connection, "client-1", envelope)


@pytest.mark.parametrize("allow_upgrade", [False, True])
async def test_http_delegates_authorization_and_preserves_endpoint_result(
    boundary_channel, monkeypatch, allow_upgrade,
):
    response = None if allow_upgrade else Response(
        403, "Forbidden", Headers({"Content-Type": "text/plain"}), b"access denied",
    )
    process_request = AsyncMock(return_value=response)
    monkeypatch.setattr(boundary_channel.gateway.endpoint, "process_request", process_request)
    connection = AsyncMock()
    request = Request("/webui/thread?chat_id=chat-2", Headers())

    result = await boundary_channel._dispatch_http(connection, request)

    assert result is response
    process_request.assert_awaited_once_with(connection, request, is_allowed=boundary_channel.is_allowed)
    authorize = process_request.await_args.kwargs["is_allowed"]
    assert authorize("client-1") is True
    assert authorize("other-client") is False


def test_chat_id_validator_accepts_only_compact_capability_keys() -> None:
    valid = [
        "a",
        "A-Z_09:chat-id",
        "x" * 64,
    ]
    invalid = [
        "",
        "x" * 65,
        "../escape",
        "a.b",
        "chat/id",
        "chat id",
        "chat\nid",
        None,
        123,
    ]

    for value in valid:
        assert is_valid_webui_chat_id(value), value
    for value in invalid:
        assert not is_valid_webui_chat_id(value), repr(value)


@pytest.mark.parametrize(
    ("raw", "expected_type"),
    [
        ("plain text", None),
        ("{not json", None),
        ("[]", None),
        ("{}", None),
        ('{"content": "hi"}', None),
        ('{"type": 42}', None),
        ('{"type": "message", "content": "hi"}', "message"),
        ('  {"type": "new_chat"}  ', "new_chat"),
    ],
)
def test_parse_envelope_only_accepts_typed_json_objects(
    raw: str,
    expected_type: str | None,
) -> None:
    parsed = _parse_envelope(raw)
    if expected_type is None:
        assert parsed is None
    else:
        assert parsed is not None
        assert parsed["type"] == expected_type


class _RecordingTransport:
    def __init__(self) -> None:
        self.connection = MagicMock(spec=ServerConnection)
        self.frames: list[dict[str, Any]] = []

    def webui_recipients(self, audience: object) -> tuple[ServerConnection, ...]:
        return (self.connection,)

    async def webui_send_raw(
        self, connection: ServerConnection, raw: str, *, label: str = "", on_sent: Callable[[], None] | None = None,
    ) -> None:
        self.frames.append(json.loads(raw))
        if on_sent:
            on_sent()


def _delivery(history, tmp_path) -> tuple[WebUIOutboundDelivery, _RecordingTransport]:
    gateway = build_gateway_services(
        config=WebSocketConfig(allow_from=["*"], websocket_requires_token=False),
        bus=MessageBus(),
        session_manager=history.sessions,
        static_dist_path=None,
        workspace_path=tmp_path,
        default_restrict_to_workspace=False,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    transport = _RecordingTransport()
    outbound = WebUIOutboundDelivery(
        transport,
        media=gateway.media,
        transcripts=gateway.transcripts,
        temporary_chats=gateway.temporary_chats,
        session_projection=gateway.session_projection,
    )
    return outbound, transport


@pytest.mark.asyncio
async def test_subscribe_hydration_is_quiet_when_no_turn_active(history, tmp_path):
    outbound, transport = _delivery(history, tmp_path)

    await outbound.hydrate("hydrate-idle-chat")

    assert transport.frames == []


@pytest.mark.asyncio
async def test_subscribe_hydration_pushes_running_when_turn_active(history, tmp_path):
    outbound, transport = _delivery(history, tmp_path)

    chat_id = "hydrate-running-chat"
    assert register_queued_websocket_turn_if_idle(chat_id, "turn-active") is not None
    try:
        started_at = websocket_turn_wall_started_at(chat_id)
        assert started_at is not None
        await outbound.hydrate(chat_id)
    finally:
        clear_websocket_turns(chat_id)

    assert transport.frames == [{
        "event": "goal_status",
        "chat_id": chat_id,
        "status": "running",
        "started_at": started_at,
        "turn_id": "turn-active",
    }]


@pytest.mark.asyncio
async def test_subscribe_hydration_includes_in_flight_tools_and_clears_when_finished(history, tmp_path):
    outbound, transport = _delivery(history, tmp_path)

    chat_id = "hydrate-tools-chat"
    assert register_queued_websocket_turn_if_idle(chat_id, "turn-active") is not None
    try:
        started_at = websocket_turn_wall_started_at(chat_id)
        assert started_at is not None
        meta = {"webui_turn_id": "turn-active"}
        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "", metadata=meta,
            event=ProgressEvent(tool_hint=True, tool_events=[
                {"call_id": "t1", "name": "exec", "arguments": {"command": "python3 app.py"}, "phase": "start", "working_directory": "/tmp"},
                {"call_id": "t2", "name": "read_file", "arguments": {"path": "a.py"}, "phase": "start"},
            ]),
        ),))
        transport.frames.clear()
        await outbound.hydrate(chat_id)
        assert transport.frames == [{
            "event": "goal_status",
            "chat_id": chat_id,
            "status": "running",
            "started_at": started_at,
            "turn_id": "turn-active",
            "tool_events": [
                {"phase": "start", "call_id": "t1", "name": "exec", "arguments": {"command": "python3 app.py"}},
                {"phase": "start", "call_id": "t2", "name": "read_file", "arguments": {"path": "a.py"}},
            ],
        }]

        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "", metadata=meta,
            event=ProgressEvent(tool_events=[{"call_id": "t2", "name": "read_file", "phase": "end"}]),
        ),))
        transport.frames.clear()
        await outbound.hydrate(chat_id)
        assert transport.frames == [{
            "event": "goal_status",
            "chat_id": chat_id,
            "status": "running",
            "started_at": started_at,
            "turn_id": "turn-active",
            "tool_events": [
                {"phase": "start", "call_id": "t1", "name": "exec", "arguments": {"command": "python3 app.py"}},
            ],
        }]

        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "", metadata=meta,
            event=GoalStatusEvent(status="idle"),
        ),))
        transport.frames.clear()
        await outbound.hydrate(chat_id)
        assert transport.frames == [{
            "event": "goal_status",
            "chat_id": chat_id,
            "status": "running",
            "started_at": started_at,
            "turn_id": "turn-active",
        }]
    finally:
        clear_websocket_turns(chat_id)
