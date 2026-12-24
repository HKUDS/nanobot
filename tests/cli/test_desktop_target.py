import ctypes
import json
import os
import socket
import tempfile
import threading
import time
import uuid
from ctypes import wintypes
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from prompt_toolkit.application import create_app_session
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput

from nanobot.cli import desktop_target
from nanobot.cli.desktop_target import (
    DesktopReply,
    DesktopTarget,
    DesktopTargetError,
    _desktop_webui_url,
    _parse_descriptor,
    _parse_reply,
    discover_desktop_target,
    dispatch_bare_desktop_target,
)


def _write_descriptor(directory: Path, *, instance_id: str, transport: str, address: str) -> None:
    directory.mkdir(mode=0o700)
    descriptor = directory / "instance-v1.json"
    descriptor.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "instanceId": instance_id,
                "transport": transport,
                "address": address,
            }
        ),
        encoding="utf-8",
    )
    descriptor.chmod(0o600)


def test_discovery_descriptor_reply_and_webui_url_validation(monkeypatch, tmp_path: Path) -> None:
    instance_id = "0b47107a-cd31-4711-b1ca-3b53dcedf90a"

    case_abs = tmp_path / "abs"
    case_abs.mkdir()
    terminal_abs = case_abs / "terminal"
    address_abs = str(terminal_abs / "connect-v1.sock")
    _write_descriptor(terminal_abs, instance_id=instance_id, transport="unix", address=address_abs)
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target.sys, "platform", "darwin")
        mp.setenv("NANOBOT_DESKTOP_ROOT", str(case_abs))
        assert discover_desktop_target() == DesktopTarget(instance_id, "unix", address_abs)

    case_rel = tmp_path / "rel"
    case_rel.mkdir()
    terminal_rel = case_rel / "terminal"
    address_rel = str(terminal_rel / "connect-v1.sock")
    _write_descriptor(terminal_rel, instance_id=instance_id, transport="unix", address=address_rel)
    with monkeypatch.context() as mp:
        mp.chdir(case_rel)
        mp.setattr(desktop_target.sys, "platform", "darwin")
        mp.setenv("NANOBOT_DESKTOP_ROOT", ".")
        assert discover_desktop_target() == DesktopTarget(instance_id, "unix", address_rel)

    raw_win = json.dumps({
        "schemaVersion": 1,
        "instanceId": instance_id,
        "transport": "namedPipe",
        "address": f"nanobot-desktop-v1-{instance_id}",
    }).encode()
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target.sys, "platform", "win32")
        assert _parse_descriptor(raw_win, directory=tmp_path) == DesktopTarget(
            instance_id, "namedPipe", f"nanobot-desktop-v1-{instance_id}",
        )

    raw_reply = json.dumps({
        "schemaVersion": 1,
        "instanceId": "7ebaf7ba-194e-4df5-a9a0-b9a760086a89",
        "state": "ready",
        "capabilities": ["webui"],
    }).encode()
    with pytest.raises(DesktopTargetError, match="incompatible"):
        _parse_reply(raw_reply, expected_instance_id=instance_id)

    assert (
        _desktop_webui_url(DesktopReply(
            "ready", frozenset({"webui"}), "http://127.0.0.1:8765/#/?bootstrapSecret=private",
        ))
        == "http://127.0.0.1:8765/#/?bootstrapSecret=private"
    )
    with pytest.raises(DesktopTargetError, match="non-loopback"):
        _desktop_webui_url(DesktopReply("ready", frozenset({"webui"}), "https://example.com/"))

    for bad_url in (
        "http://[::1/#/?bootstrapSecret=private",
        "http://localhost:invalid/#/?bootstrapSecret=private",
        "http://localhost:99999/",
        "http://localhost:0/",
        "http://evil.example\\@localhost/",
        "http://localhost\\evil.example/",
        "http://localhost/\n",
    ):
        with pytest.raises(DesktopTargetError):
            _desktop_webui_url(DesktopReply("ready", frozenset({"webui"}), bad_url))


def test_dispatch_bypass_absent_unready_and_completion(monkeypatch, capsys) -> None:
    with monkeypatch.context() as mp:
        mp.setattr(
            desktop_target,
            "discover_desktop_target",
            lambda: pytest.fail("explicit invocation must not discover Desktop"),
        )
        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        assert dispatch_bare_desktop_target(["webui", "--no-open"]) is None
        assert dispatch_bare_desktop_target(["agent"]) is None
        mp.setattr(desktop_target, "_interactive_shell", lambda: False)
        assert dispatch_bare_desktop_target([]) is None
        assert dispatch_bare_desktop_target(["webui"]) is None

    for args in ([], ["webui"]):
        with monkeypatch.context() as mp:
            mp.setenv("_NANOBOT_COMPLETE", "complete_bash")
            mp.setattr(desktop_target, "_interactive_shell", lambda: True)
            mp.setattr(
                desktop_target,
                "discover_desktop_target",
                lambda: pytest.fail("completion must bypass"),
            )
            assert dispatch_bare_desktop_target(args) is None

    capsys.readouterr()
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", lambda: None)
        assert dispatch_bare_desktop_target([]) is None
        assert "Using current Python environment:" in capsys.readouterr().out

    for args in ([], ["webui"]):
        for state in ("busy", "unavailable", "offline", "untrusted"):
            capsys.readouterr()
            with monkeypatch.context() as mp:
                class Target:
                    def request(self, _operation, _st=state):
                        if _st == "offline":
                            raise DesktopTargetError("stale socket")
                        return DesktopReply(_st, frozenset({"webui"}))

                def discover(_st=state, _cls=Target):
                    if _st == "untrusted":
                        raise DesktopTargetError("unsafe descriptor")
                    return _cls()

                mp.setattr(desktop_target, "_interactive_shell", lambda: True)
                mp.setattr(desktop_target, "discover_desktop_target", discover)
                mp.setattr(
                    desktop_target,
                    "_choose_target",
                    lambda _: pytest.fail("not a usable Desktop target"),
                )
                assert dispatch_bare_desktop_target(args) is None
                output = capsys.readouterr()
                assert "Using current Python environment:" in output.out
                assert "No backend was started" not in output.err


def test_target_picker_navigation_and_cancellation(monkeypatch, capsys) -> None:
    nav_cases = [
        ("\r", "desktop"),
        ("\x1b[B\r", "python"),
        ("\x1b[B\x1b[A\r", "desktop"),
        ("\x1b[A\r", "python"),
        ("2\r", "desktop"),
        ("\x1b[B1\r", "python"),
    ]
    for keys, expected in nav_cases:
        with create_pipe_input() as pipe_input:
            with create_app_session(input=pipe_input, output=DummyOutput()):
                pipe_input.send_text(keys)
                assert desktop_target._choose_target(
                    DesktopReply("ready", frozenset({"webui", "tui"}))
                ) == expected, f"keys={keys!r}"

    for args in ([], ["webui"]):
        for cancel in ("interrupt", "eof"):
            capsys.readouterr()
            calls: list[str] = []

            class Target:
                def request(self, operation: str, _calls=calls) -> DesktopReply:
                    _calls.append(operation)
                    assert operation == "status", "cancellation must not request attachment credentials"
                    return DesktopReply("ready", frozenset({"webui", "tui"}))

            with monkeypatch.context() as mp:
                mp.setattr(desktop_target, "_interactive_shell", lambda: True)
                mp.setattr(desktop_target, "discover_desktop_target", Target)
                mp.setattr(
                    "nanobot.cli.desktop_tui.launch_desktop_tui",
                    lambda *_: pytest.fail("cancellation started the TUI"),
                )
                mp.setattr(
                    "nanobot.cli.webui_support._launch_browser",
                    lambda *_: pytest.fail("cancellation opened a browser"),
                )
                with create_pipe_input() as pipe_input:
                    with create_app_session(input=pipe_input, output=DummyOutput()):
                        if cancel == "interrupt":
                            pipe_input.send_text("\x1b[B\x03")
                        else:
                            pipe_input.close()
                        with pytest.raises(SystemExit) as exc:
                            dispatch_bare_desktop_target(args)

            assert exc.value.code == 130
            assert calls == ["status"]
            output = capsys.readouterr()
            assert "Using current Python environment:" not in output.out
            assert "No backend was started" in output.err


def test_target_selection_outcomes_and_error_isolation(monkeypatch, capsys) -> None:
    capsys.readouterr()
    with monkeypatch.context() as mp:
        calls: list[str] = []

        class PyTarget:
            def request(self, operation: str) -> DesktopReply:
                calls.append(operation)
                return DesktopReply("ready", frozenset({"webui"}))

        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", PyTarget)
        mp.setattr(desktop_target, "_choose_target", lambda _status: "python")
        assert dispatch_bare_desktop_target(["webui"]) is None
        assert calls == ["status"]
        assert "Using current Python environment:" in capsys.readouterr().out

    capsys.readouterr()
    with monkeypatch.context() as mp:
        calls_w: list[str] = []
        browser_urls: list[str] = []
        url = "http://localhost:8765/#/?bootstrapSecret=private"

        class WebuiTarget:
            def request(self, operation: str) -> DesktopReply:
                calls_w.append(operation)
                return DesktopReply("ready", frozenset({"webui"}), url if operation == "webui" else None)

        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", WebuiTarget)
        mp.setattr(desktop_target, "_choose_target", lambda _status: "desktop")
        mp.setattr(
            "nanobot.cli.webui_support._launch_browser",
            lambda value: browser_urls.append(value) or True,
        )
        assert dispatch_bare_desktop_target(["webui"]) == 0
        assert calls_w == ["status", "webui"]
        assert browser_urls == [url]
        output = capsys.readouterr().out
        assert "Closing the browser leaves Desktop running" in output
        assert "bootstrapSecret" not in output

    capsys.readouterr()
    with monkeypatch.context() as mp:
        calls_t: list[str] = []

        class NoTuiTarget:
            def request(self, operation: str) -> DesktopReply:
                calls_t.append(operation)
                return DesktopReply("ready", frozenset({"webui"}))

        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", NoTuiTarget)
        mp.setattr(desktop_target, "_choose_target", lambda _status: "desktop")
        assert dispatch_bare_desktop_target([]) == 3
        assert calls_t == ["status", "tui"]
        err = capsys.readouterr().err
        assert "unavailable or incompatible" in err
        assert "No backend was started" in err

    capsys.readouterr()
    with monkeypatch.context() as mp:
        call_count = 0

        class DisconnectTarget:
            def request(self, _operation: str) -> DesktopReply:
                nonlocal call_count
                call_count += 1
                if call_count == 1:
                    return DesktopReply("ready", frozenset({"webui"}))
                raise DesktopTargetError("disconnected")

        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", DisconnectTarget)
        mp.setattr(desktop_target, "_choose_target", lambda _status: "desktop")
        assert dispatch_bare_desktop_target(["webui"]) == 3
        assert call_count == 2
        assert "No backend was started" in capsys.readouterr().err

    capsys.readouterr()
    with monkeypatch.context() as mp:
        url = "http://localhost:8765/#/?bootstrapSecret=private"

        class BrowserFailTarget:
            def request(self, _operation: str) -> DesktopReply:
                return DesktopReply("ready", frozenset({"webui"}), url)

        def fail_browser(_url: str) -> bool:
            raise OSError(f"Could not open {url}")

        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", BrowserFailTarget)
        mp.setattr(desktop_target, "_choose_target", lambda _: "desktop")
        mp.setattr("nanobot.cli.webui_support._launch_browser", fail_browser)
        assert dispatch_bare_desktop_target(["webui"]) == 3
        output = capsys.readouterr()
        assert "bootstrapSecret" not in output.out + output.err
        assert "Using current Python" not in output.out


@pytest.mark.skipif(os.name == "nt", reason="POSIX discovery, permissions, and venv symlinks")
def test_posix_discovery_permissions_special_files_and_venv_label(monkeypatch, tmp_path: Path) -> None:
    instance_id = "0b47107a-cd31-4711-b1ca-3b53dcedf90a"

    perm_dir = tmp_path / "perm"
    perm_dir.mkdir()
    terminal = perm_dir / "terminal"
    _write_descriptor(
        terminal, instance_id=instance_id, transport="unix", address=str(terminal / "connect-v1.sock"),
    )
    terminal.chmod(0o755)
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target.sys, "platform", "darwin")
        mp.setenv("NANOBOT_DESKTOP_ROOT", str(perm_dir))
        with pytest.raises(DesktopTargetError, match="private"):
            discover_desktop_target()

    for kind in ("fifo", "symlink"):
        case_dir = tmp_path / f"special_{kind}"
        case_dir.mkdir()
        term = case_dir / "terminal"
        term.mkdir(mode=0o700)
        descriptor = term / "instance-v1.json"
        if kind == "fifo":
            os.mkfifo(descriptor, mode=0o600)
        else:
            other = case_dir / "other"
            other.write_text("{}")
            descriptor.symlink_to(other)
        with monkeypatch.context() as mp:
            mp.setattr(desktop_target.sys, "platform", "darwin")
            mp.setenv("NANOBOT_DESKTOP_ROOT", str(case_dir))
            with pytest.raises(DesktopTargetError):
                discover_desktop_target()

    interpreter = tmp_path / "python"
    interpreter.symlink_to(desktop_target.sys.executable)
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target.sys, "executable", str(interpreter))
        assert desktop_target._python_target_label() == str(interpreter)


@pytest.mark.skipif(os.name == "nt", reason="Unix-domain socket protocol and socketpair")
def test_unix_socket_protocol_timeout_and_framing_limits(monkeypatch) -> None:
    instance_id = "0b47107a-cd31-4711-b1ca-3b53dcedf90a"

    with tempfile.TemporaryDirectory(prefix="nb-desktop-", dir="/tmp") as temporary:
        address = Path(temporary) / "connect-v1.sock"
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(str(address))
        address.chmod(0o600)
        server.listen(1)
        server.settimeout(2)
        received: list[dict[str, object]] = []

        def serve() -> None:
            client, _ = server.accept()
            with client:
                client.settimeout(2)
                request = client.makefile("rb").readline()
                received.append(json.loads(request))
                client.sendall(
                    json.dumps({
                        "schemaVersion": 1,
                        "instanceId": instance_id,
                        "state": "ready",
                        "capabilities": ["webui"],
                    }).encode()
                    + b"\n"
                )

        thread = threading.Thread(target=serve)
        thread.start()
        try:
            reply = DesktopTarget(instance_id, "unix", str(address)).request("status")
        finally:
            thread.join(timeout=2)
            server.close()

    assert reply == DesktopReply("ready", frozenset({"webui"}))
    assert received == [{"schemaVersion": 1, "instanceId": instance_id, "operation": "status"}]

    client, server = socket.socketpair()
    with client, server, pytest.raises(TimeoutError):
        desktop_target._read_socket_line(client, deadline=time.monotonic() + 0.02)

    for raw_reply in (b"{}", b"x" * 17):
        with monkeypatch.context() as mp:
            mp.setattr(desktop_target, "_MAX_MESSAGE_BYTES", 16)
            c_sock, s_sock = socket.socketpair()
            with c_sock, s_sock:
                s_sock.sendall(raw_reply)
                s_sock.shutdown(socket.SHUT_WR)
                with pytest.raises(DesktopTargetError):
                    desktop_target._read_socket_line(c_sock, deadline=time.monotonic() + 1)


def _set_pointer(pointer, value, value_type=wintypes.LPVOID):
    ctypes.cast(pointer, ctypes.POINTER(value_type)).contents.value = value


@pytest.fixture
def kernel(monkeypatch):
    api = MagicMock()
    api.WaitNamedPipeW.return_value = True
    api.CreateFileW.return_value = 11
    api.CreateEventW.return_value = 12
    monkeypatch.setattr(ctypes, "WinDLL", lambda *_a, **_kw: api, raising=False)
    monkeypatch.setattr(ctypes, "get_last_error", lambda: 997, raising=False)
    monkeypatch.setattr(desktop_target, "_verify_windows_pipe_owner", lambda *_a, **_kw: None)
    return api


def test_windows_pipe_authenticates_before_io(monkeypatch, kernel):
    def deny(*_args, **_kwargs):
        raise DesktopTargetError("wrong owner")

    monkeypatch.setattr(desktop_target, "_verify_windows_pipe_owner", deny)
    with pytest.raises(DesktopTargetError, match="wrong owner"):
        desktop_target._windows_pipe_request("local-test", b"request\n")
    kernel.WriteFile.assert_not_called()
    kernel.ReadFile.assert_not_called()
    kernel.CloseHandle.assert_called_once_with(11)
    assert kernel.CreateFileW.call_args.args[5] == 0x40110000
    assert kernel.CreateFileW.call_args.args[0] == r"\\.\pipe\local-test"


@pytest.mark.parametrize("failure", ["timeout", "interrupt", "deadline"])
def test_windows_pending_io_is_drained_before_buffers_are_freed(monkeypatch, kernel, failure):
    lifecycle = []
    kernel.WriteFile.return_value = False
    kernel.WaitForSingleObject.return_value = 258
    if failure == "interrupt":
        kernel.WaitForSingleObject.side_effect = KeyboardInterrupt
    elif failure == "deadline":
        monkeypatch.setattr(
            desktop_target, "_remaining_seconds",
            MagicMock(side_effect=[1.0, 0.5, DesktopTargetError("timed out")]),
        )
    kernel.CancelIoEx.side_effect = lambda *_: lifecycle.append("cancel") or True
    kernel.GetOverlappedResult.side_effect = (
        lambda _h, _o, _n, wait: lifecycle.append(("drain", wait)) or False
    )
    kernel.CloseHandle.side_effect = lambda handle: lifecycle.append(("close", handle))
    expected = KeyboardInterrupt if failure == "interrupt" else DesktopTargetError
    with pytest.raises(expected):
        desktop_target._windows_pipe_request("local-test", b"request\n")
    assert lifecycle == ["cancel", ("drain", True), ("close", 12), ("close", 11)]


def test_windows_synchronous_io_cannot_restart_expired_budget(monkeypatch, kernel):
    def write(_handle, _buffer, size, count, _overlapped):
        _set_pointer(count, size, wintypes.DWORD)
        return True

    kernel.WriteFile.side_effect = write
    monkeypatch.setattr(
        desktop_target, "_remaining_seconds",
        MagicMock(side_effect=[1.0, 0.5, DesktopTargetError("timed out")]),
    )
    with pytest.raises(DesktopTargetError, match="timed out"):
        desktop_target._windows_pipe_request("local-test", b"request\n")
    kernel.ReadFile.assert_not_called()
    kernel.CancelIoEx.assert_not_called()


@pytest.mark.parametrize("same_user", [False, True])
def test_windows_owner_sid_is_checked_and_handles_released(monkeypatch, same_user):
    kernel = MagicMock()
    security = MagicMock()
    kernel.GetCurrentProcess.return_value = -1

    def security_info(_handle, object_type, fields, owner, _g, _d, _s, descriptor):
        assert object_type == 6 and fields == 1
        _set_pointer(owner, 101)
        _set_pointer(descriptor, 102)
        return 0

    def open_token(_process, access, token):
        assert access == 8
        _set_pointer(token, 13)
        return True

    def token_info(_token, kind, buffer, _length, required):
        assert kind == 4
        _set_pointer(required, 64, wintypes.DWORD)
        if buffer is None:
            return False
        _set_pointer(buffer, 101 if same_user else 201)
        return True

    security.GetSecurityInfo.side_effect = security_info
    security.OpenProcessToken.side_effect = open_token
    security.GetTokenInformation.side_effect = token_info
    security.EqualSid.side_effect = lambda owner, user: owner.value == user.value
    monkeypatch.setattr(ctypes, "WinDLL", lambda *_a, **_kw: security, raising=False)
    if same_user:
        desktop_target._verify_windows_pipe_owner(11, kernel32=kernel)
    else:
        with pytest.raises(DesktopTargetError, match="not the current user"):
            desktop_target._verify_windows_pipe_owner(11, kernel32=kernel)
    security.EqualSid.assert_called_once()
    assert kernel.CloseHandle.call_args.args[0].value == 13
    assert kernel.LocalFree.call_args.args[0].value == 102


@pytest.mark.skipif(os.name != "nt", reason="Requires native Windows named pipes")
def test_native_windows_pipe_roundtrip():
    winapi = pytest.importorskip("_winapi")
    address = f"nanobot-desktop-v1-{uuid.uuid4()}"
    handle = winapi.CreateNamedPipe(
        rf"\\.\pipe\{address}",
        winapi.PIPE_ACCESS_DUPLEX | winapi.FILE_FLAG_OVERLAPPED,
        0,
        1, 8192, 8192, 1000, 0,
    )
    connected = winapi.ConnectNamedPipe(handle, overlapped=True)
    received = []
    failures = []

    def serve():
        try:
            connected.GetOverlappedResult(True)
            pending, _ = winapi.ReadFile(handle, 8192, True)
            pending.GetOverlappedResult(True)
            received.append(pending.getbuffer())
            pending, _ = winapi.WriteFile(handle, b'{"state":"ready"}\n', True)
            pending.GetOverlappedResult(True)
        except OSError as exc:
            failures.append(exc)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        assert desktop_target._windows_pipe_request(address, b"status\n") == b'{"state":"ready"}'
        thread.join(timeout=2)
        assert not thread.is_alive()
        assert received == [b"status\n"]
        assert not failures
    finally:
        connected.cancel()
        winapi.CloseHandle(handle)
        thread.join(timeout=2)
