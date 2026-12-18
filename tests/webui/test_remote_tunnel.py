import asyncio
import contextlib
import socket
import sys
from unittest.mock import AsyncMock, MagicMock

import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from nanobot.webui import remote_ssh
from nanobot.webui.remote_ssh import RemoteError, RemoteProfile, open_tunnel

PROFILE = RemoteProfile(name="Fixture", host="fixture.test")
ECHO = "import os\nwhile data := os.read(0, 65536):\n os.write(1, data)\n"


def assert_owned(port):
    with socket.socket() as competitor:
        competitor.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        with pytest.raises(OSError):
            competitor.bind(("127.0.0.1", port))
            competitor.listen()


@pytest.fixture
def ssh_child(monkeypatch):
    real_spawn = asyncio.create_subprocess_exec
    children = []
    state = {"script": ECHO, "port": 0, "gate": None, "started": asyncio.Event()}
    monkeypatch.setattr(remote_ssh.shutil, "which", lambda _: "fixture-ssh")
    monkeypatch.setattr(remote_ssh.SSHMaster, "arguments", AsyncMock(side_effect=lambda channel: channel))

    async def spawn(*args, **kwargs):
        assert args[-3:] == ("-W", "127.0.0.1:8765", "fixture.test")
        assert "-L" not in args
        assert_owned(state["port"])
        child = await real_spawn(sys.executable, "-u", "-c", state["script"], **kwargs)
        children.append(child)
        state["started"].set()
        if state["gate"] is not None:
            await state["gate"].wait()
        return child

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    return state, children


def _reset_ssh_child(state, children, *, script=ECHO, gate=None):
    children.clear()
    state["script"] = script
    state["port"] = 0
    state["gate"] = gate
    state["started"] = asyncio.Event()


async def test_tunnel_streams_binary_http_and_websocket(ssh_child):
    import httpx

    state, children = ssh_child

    # Large binary stream and half-close
    tunnel = await open_tunnel(PROFILE, 8765)
    state["port"] = tunnel.port
    reader, writer = await asyncio.open_connection("127.0.0.1", tunnel.port)
    payload = bytes(range(256)) * 4096

    async def upload():
        writer.write(payload)
        await writer.drain()
        writer.write_eof()

    try:
        _, response = await asyncio.wait_for(asyncio.gather(upload(), reader.read()), 10)
        assert response == payload
        assert_owned(tunnel.port)
    finally:
        writer.close()
        await writer.wait_closed()
        await tunnel.close()
    assert children and all(child.returncode is not None for child in children)

    # HTTP keepalive and chunked upload
    http_script = """
import sys
stream = sys.stdin.buffer
while stream.readline():
    headers = {}
    while (line := stream.readline()) not in (b'\\r\\n', b''):
        key, value = line.decode().split(':', 1)
        headers[key.lower()] = value.strip()
    if headers.get('transfer-encoding') == 'chunked':
        body = b''
        while size := int(stream.readline(), 16):
            body += stream.read(size)
            stream.read(2)
        stream.read(2)
    else:
        body = stream.read(int(headers.get('content-length', '0')))
    sys.stdout.buffer.write(b'HTTP/1.1 200 OK\\r\\nContent-Length: ' + str(len(body)).encode() + b'\\r\\n\\r\\n' + body)
    sys.stdout.buffer.flush()
"""
    _reset_ssh_child(state, children, script=http_script)
    tunnel = await open_tunnel(PROFILE, 8765)
    state["port"] = tunnel.port

    async def chunks():
        for _ in range(4):
            yield b"chunk" * 10000

    try:
        async with httpx.AsyncClient(trust_env=False) as client:
            base = f"http://127.0.0.1:{tunnel.port}"
            response = await client.post(base, content=chunks())
            assert response.content == b"chunk" * 40000
            response = await client.post(base, content=b"keepalive")
            assert response.content == b"keepalive"
    finally:
        await tunnel.close()

    # WebSocket upgrade and bidirectional messages
    async def echo(websocket):
        async for message in websocket:
            await websocket.send(message)

    async with serve(echo, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        ws_script = f"""
import os, socket, threading
upstream = socket.create_connection(('127.0.0.1', {port}))
def upload():
    while data := os.read(0, 65536):
        upstream.sendall(data)
    upstream.shutdown(socket.SHUT_WR)
threading.Thread(target=upload, daemon=True).start()
while data := upstream.recv(65536):
    os.write(1, data)
"""
        _reset_ssh_child(state, children, script=ws_script)
        tunnel = await open_tunnel(PROFILE, 8765)
        state["port"] = tunnel.port
        try:
            async with connect(f"ws://127.0.0.1:{tunnel.port}", proxy=None) as websocket:
                for message in ["hello", bytes(range(256)) * 1000, "still connected"]:
                    await websocket.send(message)
                    assert await asyncio.wait_for(websocket.recv(), 5) == message
        finally:
            await tunnel.close()


async def test_tunnel_pause_resume_and_listener_release(ssh_child, tmp_path):
    state, children = ssh_child

    # Pause keeps origin reserved, rejects new connections without spawning, and resume reuses it
    tunnel = await open_tunnel(PROFILE, 8765)
    state["port"] = tunnel.port
    reader, writer = await asyncio.open_connection("127.0.0.1", tunnel.port)
    try:
        writer.write(b"first")
        await writer.drain()
        assert await asyncio.wait_for(reader.readexactly(5), 5) == b"first"
        await tunnel.pause()
        assert not tunnel.active
        assert_owned(tunnel.port)
        assert all(child.returncode is not None for child in children)
        assert await reader.read() == b""
        blocked_reader, blocked_writer = await asyncio.open_connection("127.0.0.1", tunnel.port)
        try:
            assert await asyncio.wait_for(blocked_reader.read(), 2) == b""
            assert len(children) == 1
        finally:
            blocked_writer.close()
            await blocked_writer.wait_closed()
        tunnel.resume(PROFILE, 8765, tmp_path / "missing-known-hosts")
        resumed_reader, resumed_writer = await asyncio.open_connection("127.0.0.1", tunnel.port)
        try:
            resumed_writer.write(b"second")
            await resumed_writer.drain()
            assert await asyncio.wait_for(resumed_reader.readexactly(6), 5) == b"second"
        finally:
            resumed_writer.close()
            await resumed_writer.wait_closed()
    finally:
        writer.close()
        await writer.wait_closed()
        await tunnel.close()
    assert all(child.returncode is not None for child in children)

    # Idle listener is released only on final close, not on pause
    idle_tunnel = await open_tunnel(PROFILE, 8765)
    try:
        assert_owned(idle_tunnel.port)
        await idle_tunnel.pause()
        assert_owned(idle_tunnel.port)
    finally:
        await idle_tunnel.close()
    with contextlib.closing(socket.socket()) as replacement:
        replacement.bind(("127.0.0.1", idle_tunnel.port))
        replacement.listen()


async def test_tunnel_ssh_failure_and_cancellation_cleanup(ssh_child):
    state, children = ssh_child

    # Failed SSH records ssh_auth_failed and never releases origin before or after pause
    _reset_ssh_child(
        state, children,
        script="import sys\nsys.stderr.write('Permission denied\\n' + 'x' * 100000)\nsys.exit(255)",
    )
    tunnel = await open_tunnel(PROFILE, 8765)
    state["port"] = tunnel.port
    reader, writer = await asyncio.open_connection("127.0.0.1", tunnel.port)
    try:
        assert await asyncio.wait_for(reader.read(), 5) == b""
        await asyncio.gather(*tunnel._streams)
        assert tunnel.error == "ssh_auth_failed"
        assert_owned(tunnel.port)
        await tunnel.pause()
        assert_owned(tunnel.port)
    finally:
        writer.close()
        await writer.wait_closed()
        await tunnel.close()
    assert children[0].returncode == 255

    # Cancellation during subprocess creation waits and reaps child
    _reset_ssh_child(state, children, script=ECHO, gate=asyncio.Event())
    tunnel = await open_tunnel(PROFILE, 8765)
    state["port"] = tunnel.port
    reader, writer = await asyncio.open_connection("127.0.0.1", tunnel.port)
    try:
        await asyncio.wait_for(state["started"].wait(), 5)
        paused = asyncio.create_task(tunnel.pause())
        await asyncio.sleep(0)
        assert not paused.done()
        assert_owned(tunnel.port)
        state["gate"].set()
        await asyncio.wait_for(paused, 5)
        assert children[0].returncode is not None
        assert await reader.read() == b""
    finally:
        state["gate"].set()
        writer.close()
        await writer.wait_closed()
        await tunnel.close()

    # Cancellation before relay starts closes client writer and clears stream set
    stub_tunnel = remote_ssh.Tunnel([], 0)
    stub_tunnel.server = MagicMock(is_serving=lambda: True)
    stub_writer = MagicMock()
    stub_tunnel.accept(asyncio.StreamReader(), stub_writer)
    await stub_tunnel.pause()
    stub_writer.close.assert_called()
    assert not stub_tunnel._streams


async def test_listener_binding_exclusivity_and_retired_ports(monkeypatch):
    # Occupied port is rejected even when existing owner uses SO_REUSEADDR
    with monkeypatch.context() as mp:
        mp.setattr(remote_ssh.shutil, "which", lambda _: "fixture-ssh")
        with socket.socket() as owner:
            owner.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            owner.bind(("127.0.0.1", 0))
            owner.listen()
            with pytest.raises(RemoteError, match="local_port_in_use"):
                await open_tunnel(PROFILE, 8765, local_port=owner.getsockname()[1])

    # Windows listener uses exclusive bind when SO_EXCLUSIVEADDRUSE is present
    with monkeypatch.context() as mp:
        listener = MagicMock()
        listener.getsockname.return_value = ("127.0.0.1", 24000)
        mp.setattr(remote_ssh.socket, "socket", lambda: listener)
        mp.setattr(remote_ssh.socket, "SO_EXCLUSIVEADDRUSE", 123456, raising=False)
        assert remote_ssh._listen(24000, set()) is listener
        listener.setsockopt.assert_called_once_with(socket.SOL_SOCKET, 123456, 1)
        listener.bind.assert_called_once_with(("127.0.0.1", 24000))

    # New origin skips retired ports without releasing them early
    with monkeypatch.context() as mp:
        retired, fresh = MagicMock(), MagicMock()
        retired.getsockname.return_value = ("127.0.0.1", 24000)
        fresh.getsockname.return_value = ("127.0.0.1", 24001)

        def sockets():
            yield retired
            retired.close.assert_not_called()
            yield fresh

        candidates = sockets()
        mp.setattr(remote_ssh.socket, "socket", lambda: next(candidates))
        assert remote_ssh._listen(0, {24000}) is fresh
        retired.close.assert_called_once()
        fresh.close.assert_not_called()
