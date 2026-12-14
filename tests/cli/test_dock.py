import asyncio
import os
import socket
import sys
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path

import pytest

from nanobot.cli import dock
from nanobot.cli._macos_dock import _Clients, _serve, is_local_browser_url


def test_dock_icon_guards_url_validation_and_error_handling(monkeypatch, tmp_path):
    # Non-macOS platforms neither prepare files nor launch an icon
    for platform in ("linux", "win32"):
        case_dir = tmp_path / f"platform_{platform}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(dock.sys, "platform", platform)
            mp.setattr(dock, "_attach", lambda *_: pytest.fail("must not launch"))
            with dock.dock_icon("http://127.0.0.1:8765/", instance=case_dir / "gateway.json"):
                pass
            assert list(case_dir.iterdir()) == []

    # Explicit opt-out and SSH sessions do not launch on darwin
    with monkeypatch.context() as mp:
        mp.setattr(dock.sys, "platform", "darwin")
        mp.setattr(dock, "_attach", lambda *_: pytest.fail("must not launch"))
        with dock.dock_icon("http://127.0.0.1:8765/", instance=tmp_path, enabled=False):
            pass
        mp.setenv("SSH_CONNECTION", "test")
        with dock.dock_icon("http://127.0.0.1:8765/", instance=tmp_path):
            pass

    # Optional attach failure does not swallow WebUI failure or leak sensitive error details
    with monkeypatch.context() as mp:
        warnings = []
        mp.setattr(dock, "_desktop_available", lambda: True)
        mp.setattr(dock, "_directory", lambda *_: tmp_path)
        mp.setattr(dock.logger, "warning", warnings.append)

        def unavailable(*_):
            raise OSError("sensitive-url-fragment")

        mp.setattr(dock, "_attach", unavailable)
        with pytest.raises(RuntimeError, match="gateway failure"):
            with dock.dock_icon("http://127.0.0.1:8765/", instance=tmp_path):
                raise RuntimeError("gateway failure")
        assert len(warnings) == 1
        assert "sensitive" not in warnings[0]

    # Context releases connection even on KeyboardInterrupt
    with monkeypatch.context() as mp:
        first, other = socket.socketpair()
        mp.setattr(dock, "_desktop_available", lambda: True)
        mp.setattr(dock, "_directory", lambda *_: tmp_path)
        mp.setattr(dock, "_attach", lambda *_: first)
        with other, pytest.raises(KeyboardInterrupt):
            try:
                with dock.dock_icon("http://127.0.0.1:8765/", instance=tmp_path):
                    raise KeyboardInterrupt
            finally:
                other.settimeout(1)
                assert other.recv(1) == b""

    # Private socket only accepts local browser URLs
    url_cases = [
        ("http://127.0.0.1:8765/#/?bootstrapSecret=test", True),
        ("http://localhost:8765/", True),
        ("http://[::1]:5173/", True),
        ("http://example.com:8765/", False),
        ("http://127.0.0.1.example.com:8765/", False),
        ("http://user:pass@127.0.0.1:8765/", False),
        ("file:///tmp/index.html", False),
        ("http://127.0.0.1:8765/\n", False),
        ("http://127.0.0.1:99999/", False),
    ]
    for url, valid in url_cases:
        assert is_local_browser_url(url) is valid, url

    # Background preference write failure never blocks the launcher
    with monkeypatch.context() as mp:
        mp.setattr(dock, "_desktop_available", lambda: True)
        not_directory = tmp_path / "file"
        not_directory.write_text("test")
        dock.request_gateway_icon(not_directory / "gateway.json", enabled=True)


@pytest.mark.skipif(sys.platform == "win32", reason="Darwin/Unix helper startup contract")
def test_unix_dock_helper_startup_private_cache_and_bundle(monkeypatch, tmp_path):
    import plistlib
    from unittest.mock import MagicMock

    # Interrupt during handshake closes connection and terminates helper
    with monkeypatch.context() as mp:
        connection = MagicMock()
        connection.recv.side_effect = KeyboardInterrupt
        process = MagicMock()
        process.poll.return_value = None
        attempts = iter((None, connection))
        mp.setattr(dock, "_connect", lambda *_: next(attempts))
        mp.setattr(dock, "_bundle", lambda *_: Path("unused-test-interpreter"))
        mp.setattr(dock.subprocess, "Popen", lambda *_args, **_kwargs: process)
        with tempfile.TemporaryDirectory(prefix="nb-dock-") as name, pytest.raises(KeyboardInterrupt):
            dock._attach(Path(name), "http://127.0.0.1:8765/")
        connection.close.assert_called_once()
        process.terminate.assert_called_once()

    # Cold helper startup keeps connection until ready (beyond old 2s deadline)
    with monkeypatch.context() as mp:
        helper = tmp_path / "slow-helper.py"
        helper.write_text("""import socket, sys, time
listener = socket.socket(fileno=int(sys.argv[1]))
time.sleep(2.5)
connection, _ = listener.accept()
with connection:
    assert connection.recv(8192).endswith(b'\\n')
    connection.sendall(b'1')
    assert connection.recv(1) == b''
listener.close()
""")
        spawned = []
        popen = dock.subprocess.Popen

        def launch(*args, **kwargs):
            proc = popen(*args, **kwargs)
            spawned.append(proc)
            return proc

        mp.setattr(dock, "_WORKER", helper)
        mp.setattr(dock, "_bundle", lambda _: Path(sys.executable))
        mp.setattr(dock.subprocess, "Popen", launch)
        with tempfile.TemporaryDirectory(prefix="nb-dock-") as name:
            try:
                conn = dock._attach(Path(name), "http://127.0.0.1:8765/")
                conn.close()
                assert spawned[0].wait(timeout=3) == 0
            finally:
                for proc in spawned:
                    if proc.poll() is None:
                        proc.terminate()
                    proc.wait(timeout=3)

    # Private cache rejects shared permissions and symlinks
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    shared = cache_dir / "shared"
    shared.mkdir(mode=0o755)
    shared.chmod(0o755)
    with pytest.raises(PermissionError):
        dock._private_directory(shared)
    private = cache_dir / "private"
    dock._private_directory(private)
    link = cache_dir / "link"
    link.symlink_to(private, target_is_directory=True)
    with pytest.raises(PermissionError):
        dock._private_directory(link)

    # Bundle symlinks current python and contains only metadata/icon, never login URL
    bundle_dir = tmp_path / "bundle"
    bundle_dir.mkdir()
    executable = dock._bundle(bundle_dir)
    assert executable.is_symlink()
    assert os.readlink(executable) == sys.executable
    info = plistlib.loads((executable.parent.parent / "Info.plist").read_bytes())
    assert info["CFBundleDisplayName"] == "nanobot"
    assert (executable.parent.parent / "Resources" / "dock-icon.png").read_bytes() == dock._ICON.read_bytes()
    assert len([path for path in bundle_dir.rglob("*") if path.is_file()]) == 3


@contextmanager
def _server():
    # macOS has a short AF_UNIX address limit; pytest's nested tmp_path can exceed it.
    with tempfile.TemporaryDirectory(prefix="nb-dock-") as name:
        address = Path(name) / "s"
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(address))
        listener.listen()
        clients = _Clients()
        stopped = threading.Event()
        from filelock import FileLock
        with FileLock(str(address.parent / "start.lock")):
            thread = threading.Thread(target=_serve, args=(listener, address, clients, stopped.set))
            thread.start()
            first = _join(address, "http://127.0.0.1:8765/#/first")
        try:
            yield address, first, clients, stopped
        finally:
            first.close()
            assert stopped.wait(3)
            thread.join(timeout=1)


def _join(address, url):
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.settimeout(2)
    connection.connect(str(address))
    connection.sendall(url.encode() + b"\n")
    assert connection.recv(1) == b"1"
    return connection


@pytest.mark.skipif(sys.platform == "win32", reason="Darwin/Unix socket lifetime contract")
def test_unix_shared_dock_socket_lifecycle():
    from filelock import FileLock

    # Shared icon survives first launcher exit and stops after last
    with _server() as (address, first, clients, stopped):
        second = _join(address, "http://127.0.0.1:8765/#/second")
        try:
            assert clients.current_url().endswith("/second")
            first.close()
            assert not stopped.wait(0.15)
            assert address.exists()
        finally:
            second.close()
        assert stopped.wait(3)
        assert not address.exists()
        assert clients.current_url() is None

    # Rejected peer does not replace live URL or stop icon
    with _server() as (address, first, clients, stopped):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as invalid:
            invalid.settimeout(2)
            invalid.connect(str(address))
            invalid.sendall(b"https://example.com/\n")
            assert invalid.recv(1) == b""
        assert clients.current_url().endswith("/first")
        assert not stopped.is_set()
        first.close()

    # New launcher can join while previous launcher exits under start.lock
    with _server() as (address, first, _clients, stopped):
        with FileLock(str(address.parent / "start.lock")):
            first.close()
            assert not stopped.wait(0.15)
            second = _join(address, "http://127.0.0.1:8765/#/next")
        try:
            assert not stopped.wait(0.15)
        finally:
            second.close()


async def test_background_dock_presence_activation_and_cancellation(monkeypatch, tmp_path):
    # Background presence waits for activation and remembers explicit requests
    with monkeypatch.context() as mp:
        mp.setattr(dock, "_desktop_available", lambda: True)
        instance = tmp_path / "run" / "gateway.json"
        entered, closed = threading.Event(), threading.Event()

        @contextmanager
        def icon(url, **_kwargs):
            assert url == "http://127.0.0.1:8765/"
            entered.set()
            try:
                yield
            finally:
                closed.set()

        mp.setattr(dock, "dock_icon", icon)
        dock.request_gateway_icon(instance, enabled=True)
        intent = instance.with_suffix(".dock").read_text()
        assert intent.startswith("show:") and "http" not in intent
        activated = asyncio.Event()
        watcher = asyncio.create_task(dock.watch_gateway_icon(
            "http://127.0.0.1:8765/", instance=instance, activated=activated,
        ))
        try:
            await asyncio.sleep(0)
            assert not entered.is_set()
            activated.set()
            assert await asyncio.to_thread(entered.wait, 2)
            dock.request_gateway_icon(instance, enabled=False)
            assert await asyncio.to_thread(closed.wait, 2)
            entered.clear()
            closed.clear()
            dock.request_gateway_icon(instance, enabled=True)
            assert await asyncio.to_thread(entered.wait, 2)
        finally:
            watcher.cancel()
            with pytest.raises(asyncio.CancelledError):
                await watcher
        assert closed.is_set()
        entered.clear()
        watcher = asyncio.create_task(dock.watch_gateway_icon(
            "http://127.0.0.1:8765/", instance=instance, activated=activated,
        ))
        try:
            assert await asyncio.to_thread(entered.wait, 2)
        finally:
            watcher.cancel()
            with pytest.raises(asyncio.CancelledError):
                await watcher

    # Cancelled gateway joins pending dock startup before releasing it
    with monkeypatch.context() as mp:
        mp.setattr(dock, "_desktop_available", lambda: True)
        started, release, closed = threading.Event(), threading.Event(), threading.Event()

        @contextmanager
        def slow_icon(*_args, **_kwargs):
            started.set()
            assert release.wait(3)
            try:
                yield
            finally:
                closed.set()

        mp.setattr(dock, "dock_icon", slow_icon)
        instance = tmp_path / "cancel_gateway.json"
        dock.request_gateway_icon(instance, enabled=True)
        activated = asyncio.Event()
        activated.set()
        watcher = asyncio.create_task(dock.watch_gateway_icon(
            "http://127.0.0.1:8765/", instance=instance, activated=activated,
        ))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            watcher.cancel()
            await asyncio.sleep(0)
            assert not watcher.done()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await watcher
        assert closed.is_set()
