import json
import os
import socket
import tempfile
import threading
import time
from pathlib import Path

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

    # macOS discovery with absolute and relative desktop root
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

    # Descriptor transport bound to platform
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

    # Reply must match selected instance
    raw_reply = json.dumps({
        "schemaVersion": 1,
        "instanceId": "7ebaf7ba-194e-4df5-a9a0-b9a760086a89",
        "state": "ready",
        "capabilities": ["webui"],
    }).encode()
    with pytest.raises(DesktopTargetError, match="incompatible"):
        _parse_reply(raw_reply, expected_instance_id=instance_id)

    # WebUI URL requires ready capability, loopback, and valid protocol URL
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
    # Non-bare or non-interactive invocations do not discover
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

    # Completion never discovers Desktop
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

    # Absent Desktop selects current Python
    capsys.readouterr()
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target, "_interactive_shell", lambda: True)
        mp.setattr(desktop_target, "discover_desktop_target", lambda: None)
        assert dispatch_bare_desktop_target([]) is None
        assert "Using current Python environment:" in capsys.readouterr().out

    # Unready Desktop states preserve Python before selection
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
    # Choosing python does not request desktop operation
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

    # Choosing desktop webui revalidates and opens browser without leaking secret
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

    # Choosing desktop TUI without tui capability fails without fallback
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

    # Disconnect after desktop selection never falls back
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

    # Browser launch failure does not leak bootstrap secret or fall back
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

    # Rejects non-private directory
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

    # Rejects special files (fifo and symlink) without blocking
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

    # Python label preserves venv symlink path
    interpreter = tmp_path / "python"
    interpreter.symlink_to(desktop_target.sys.executable)
    with monkeypatch.context() as mp:
        mp.setattr(desktop_target.sys, "executable", str(interpreter))
        assert desktop_target._python_target_label() == str(interpreter)


@pytest.mark.skipif(os.name == "nt", reason="Unix-domain socket protocol and socketpair")
def test_unix_socket_protocol_timeout_and_framing_limits(monkeypatch) -> None:
    instance_id = "0b47107a-cd31-4711-b1ca-3b53dcedf90a"

    # Unix request revalidates instance identity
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

    # Response timeout bounded
    client, server = socket.socketpair()
    with client, server, pytest.raises(TimeoutError):
        desktop_target._read_socket_line(client, deadline=time.monotonic() + 0.02)

    # Truncated or oversized reply rejected
    for raw_reply in (b"{}", b"x" * 17):
        with monkeypatch.context() as mp:
            mp.setattr(desktop_target, "_MAX_MESSAGE_BYTES", 16)
            c_sock, s_sock = socket.socketpair()
            with c_sock, s_sock:
                s_sock.sendall(raw_reply)
                s_sock.shutdown(socket.SHUT_WR)
                with pytest.raises(DesktopTargetError):
                    desktop_target._read_socket_line(c_sock, deadline=time.monotonic() + 1)
