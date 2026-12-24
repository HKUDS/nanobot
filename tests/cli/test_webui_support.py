import ctypes
import os
import shlex
import subprocess
import sys
import webbrowser
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import quote

import pytest
from rich.console import Console

from nanobot.cli import desktop_target, webui_support
from nanobot.cli.webui_support import _prepare_webui_bundle_for_gateway
from nanobot.config.schema import Config


def test_webui_ready_output_and_port_conflict_diagnostics(monkeypatch) -> None:
    password = "local/中文+#?" * 5
    config = Config(channels={"websocket": {"tokenIssueSecret": password}})
    url = webui_support._webui_browser_url(config)
    config_path = Path("/srv/nanobot/config.json")

    for width in (32, 100):
        output = StringIO()
        with monkeypatch.context() as mp:
            mp.setattr(webui_support, "console", Console(file=output, width=width))
            mp.setattr(
                webui_support.shutil,
                "which",
                lambda name: "/usr/local/bin/nanobot" if name == "nanobot" else None,
            )
            webui_support._print_webui_ready(
                config, config_path, url, workspace=None, dev=False, managed=True,
            )

        lines = output.getvalue().splitlines()
        assert f"http://127.0.0.1:8765/#/?bootstrapSecret={quote(password, safe='')}" in lines, width
        assert "Page: http://127.0.0.1:8765" in lines, width
        assert lines.index(url) < lines.index("Page: http://127.0.0.1:8765"), width
        assert lines[lines.index(url) - 1] == "Open in your browser:", width
        assert output.getvalue().count("bootstrapSecret=") == 1, width
        assert "Open in your browser:" in output.getvalue(), width
        assert f"Config: {config_path}" in lines, width
        log_command = next(line.removeprefix("Logs: ") for line in lines if line.startswith("Logs: "))
        assert shlex.split(log_command, posix=sys.platform != "win32") == [
            "nanobot",
            "gateway",
            "logs",
            "--config",
            str(config_path),
        ], width

    lifecycle_config = Config(channels={"websocket": {"tokenIssueSecret": "fixture-secret"}})
    lifecycle_url = webui_support._webui_browser_url(lifecycle_config)
    with monkeypatch.context() as mp:
        mp.setattr(
            webui_support.shutil,
            "which",
            lambda name: "/usr/local/bin/nanobot" if name == "nanobot" else None,
        )
        stop_output = StringIO()
        mp.setattr(webui_support, "console", Console(file=stop_output, width=120))
        webui_support._print_webui_ready(
            lifecycle_config, config_path, lifecycle_url,
            workspace=None, dev=False, managed=True, stops_on_exit=True,
        )
        assert "Press Ctrl+C to stop WebUI and the gateway." in stop_output.getvalue()

        detach_output = StringIO()
        mp.setattr(webui_support, "console", Console(file=detach_output, width=120))
        webui_support._print_webui_ready(
            lifecycle_config, config_path, lifecycle_url,
            workspace=None, dev=False, managed=True, stops_on_exit=False,
        )
        assert "Press Ctrl+C to detach (gateway keeps running)." in detach_output.getvalue()

    def render(**kwargs) -> str:
        output = StringIO()
        with monkeypatch.context() as mp:
            mp.setattr(webui_support, "console", Console(file=output, width=140))
            webui_support._print_foreground_port_conflict(
                webui_url="http://127.0.0.1:8765/#/?bootstrapSecret=do-not-leak",
                gateway_host="127.0.0.1",
                gateway_port=18790,
                **kwargs,
            )
        return output.getvalue()

    webui_only = render(
        webui_port_taken=True,
        gateway_port_taken=False,
        existing_nanobot_gateway=False,
    )
    assert "WebUI port 8765" in webui_only
    assert "--port" in webui_only
    assert "--gateway-port" not in webui_only
    assert "Another process" in webui_only
    assert "Another nanobot" not in webui_only
    assert "do-not-leak" not in webui_only

    gateway_foreign = render(
        webui_port_taken=False,
        gateway_port_taken=True,
        existing_nanobot_gateway=False,
    )
    assert "Gateway health port 18790" in gateway_foreign
    assert "--gateway-port" in gateway_foreign
    assert "--port" not in gateway_foreign
    assert "Another process" in gateway_foreign
    assert "Another nanobot" not in gateway_foreign

    gateway_nanobot = render(
        webui_port_taken=False,
        gateway_port_taken=True,
        existing_nanobot_gateway=True,
    )
    assert "Gateway health port 18790" in gateway_nanobot
    assert "Another nanobot gateway" in gateway_nanobot
    assert "--gateway-port" in gateway_nanobot

    both_nanobot = render(
        webui_port_taken=True,
        gateway_port_taken=True,
        existing_nanobot_gateway=True,
    )
    assert "WebUI port 8765" in both_nanobot
    assert "Gateway health port 18790" in both_nanobot
    assert "--port" in both_nanobot
    assert "--gateway-port" in both_nanobot
    assert "Another nanobot instance" in both_nanobot


def test_unix_browser_launch_fallback_and_redacted_errors(monkeypatch, tmp_path, capfd) -> None:
    delayed_dir = tmp_path / "delayed"
    delayed_dir.mkdir()
    launcher = delayed_dir / "failing_browser.py"
    launcher.write_text(
        "import sys, time\n"
        "time.sleep(0.1)\n"
        "print('launcher stdout: ' + sys.argv[-1])\n"
        "print('gio: ' + sys.argv[-1] + ': Operation not supported', file=sys.stderr)\n"
        "sys.exit(1)\n",
        encoding="utf-8",
    )
    browser = webbrowser.BackgroundBrowser([sys.executable, str(launcher), "%s"])
    capfd.readouterr()
    with monkeypatch.context() as mp:
        mp.setattr(webui_support.sys, "platform", "linux")
        mp.delenv("WSL_DISTRO_NAME", raising=False)
        mp.delenv("BROWSER", raising=False)
        mp.setattr(webbrowser, "_tryorder", ["nanobot-test-browser"])
        mp.setattr(webui_support.webbrowser, "get", lambda _choice=None: browser)
        assert not webui_support._open_webui_browser(
            "http://127.0.0.1:8765/#/?bootstrapSecret=private-test-credential", wait=False,
        )

    captured = capfd.readouterr()
    assert "Could not open a browser automatically." in captured.out
    assert "Open the link above." in " ".join(captured.out.split())
    assert "private-test-credential" not in captured.out + captured.err
    assert "Operation not supported" not in captured.out + captured.err
    assert "launcher stdout" not in captured.out + captured.err

    custom_dir = tmp_path / "custom"
    custom_dir.mkdir()
    custom_launcher = custom_dir / "custom browser.py"
    result = custom_dir / "received.txt"
    custom_launcher.write_text(
        "import pathlib, sys\n"
        "pathlib.Path(sys.argv[1]).write_text(sys.argv[2], encoding='utf-8')\n",
        encoding="utf-8",
    )
    command = shlex.join([sys.executable, str(custom_launcher), str(result), "%s"])
    custom_url = "http://127.0.0.1:8765/#/?bootstrapSecret=custom%20password"
    with monkeypatch.context() as mp:
        mp.setenv("WSL_DISTRO_NAME", "Ubuntu")
        mp.setenv("BROWSER", f"unavailable-nanobot-test-browser{os.pathsep}{command}")
        mp.setenv("DISPLAY", "")
        mp.setenv("WAYLAND_DISPLAY", "")
        mp.setattr(webbrowser, "_tryorder", None)
        mp.setattr(webbrowser, "_browsers", {})
        mp.setattr(webui_support.sys, "platform", "linux")
        assert webui_support._launch_browser(custom_url)
    assert result.read_text(encoding="utf-8") == custom_url

    for failure in ("missing", "exits"):
        case_dir = tmp_path / f"fallback_{failure}"
        case_dir.mkdir()
        fb_launcher = case_dir / "browser.py"
        received = case_dir / "received.txt"
        fb_launcher.write_text(
            "import pathlib, sys\n"
            "if sys.argv[1] == 'fail':\n"
            "    print(sys.argv[-1], file=sys.stderr)\n"
            "    sys.exit(1)\n"
            "pathlib.Path(sys.argv[1]).write_text(sys.argv[2], encoding='utf-8')\n",
            encoding="utf-8",
        )
        selected = (
            "unavailable-nanobot-test-browser" if failure == "missing"
            else shlex.join([sys.executable, str(fb_launcher), "fail", "%s"])
        )
        fallback = webbrowser.BackgroundBrowser([sys.executable, str(fb_launcher), str(received), "%s"])
        register_standard = webbrowser.register_standard_browsers

        def register_browsers(_reg=register_standard, _fb=fallback):
            _reg()
            webbrowser.register("nanobot-test-platform-browser", None, _fb)

        capfd.readouterr()
        url = "http://127.0.0.1:8765/#/?bootstrapSecret=private-test-credential"
        with monkeypatch.context() as mp:
            mp.setenv("BROWSER", selected)
            mp.setenv("WSL_DISTRO_NAME", "Ubuntu")
            mp.setenv("DISPLAY", "")
            mp.setenv("WAYLAND_DISPLAY", "")
            mp.setenv("TERM", "")
            mp.setattr(webbrowser, "_tryorder", None)
            mp.setattr(webbrowser, "_browsers", {})
            mp.setattr(webbrowser, "register_standard_browsers", register_browsers)
            mp.setattr(webui_support.sys, "platform", "linux")
            assert webui_support._launch_browser(url), failure
        assert received.read_text(encoding="utf-8") == url, failure
        captured = capfd.readouterr()
        assert "private-test-credential" not in captured.out + captured.err, failure

    opened = []
    controller = SimpleNamespace(open=lambda url, **options: opened.append((url, options)) or True)
    with monkeypatch.context() as mp:
        mp.delenv("BROWSER", raising=False)
        mp.setattr(webbrowser, "_tryorder", ["nanobot-test-browser"])
        mp.setattr(webui_support.webbrowser, "get", lambda _choice=None: controller)
        assert webui_support._launch_unix_browser("http://127.0.0.1:8765/")
    assert opened == [("http://127.0.0.1:8765/", {"new": 2, "autoraise": True})]


def test_webui_bundle_build_mode_and_local_channel_config(monkeypatch) -> None:
    for mode in ("warn", "skip"):
        modes: list[str] = []
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.cli.webui_support.inspect_webui_bundle",
                lambda: SimpleNamespace(source_available=True),
            )
            mp.setattr("nanobot.cli.webui_support._webui_channel_enabled", lambda _config: True)
            mp.setattr(
                "nanobot.cli.webui_support.ensure_webui_bundle",
                lambda _modes=modes, **kwargs: _modes.append(kwargs["mode"]),
            )
            _prepare_webui_bundle_for_gateway(Config(), mode=mode)
        assert modes == [mode], mode

    for host in ("0.0.0.0", "::", "192.168.1.25"):
        config = Config(
            channels={
                "websocket": {
                    "enabled": True,
                    "host": host,
                    "port": 8765,
                    "tokenIssueSecret": "existing-secret",
                }
            }
        )
        changed = webui_support._ensure_local_webui_channel(config, port=9001, yes=True)
        assert changed is True, host
        websocket = config.channels.websocket
        assert websocket["host"] == host, host
        assert websocket["port"] == 9001, host
        assert websocket["tokenIssueSecret"] == "existing-secret", host

    fresh = Config()
    assert webui_support._ensure_local_webui_channel(fresh, port=9002, yes=True) is True
    websocket = fresh.channels.websocket
    assert websocket["enabled"] is True
    assert websocket["host"] == "127.0.0.1"
    assert websocket["port"] == 9002
    assert websocket["tokenIssueSecret"]


def test_gateway_health_and_background_attach_lifecycle(monkeypatch, tmp_path: Path) -> None:
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    payload = json.dumps({
        "status": "ok",
        "ready": True,
        "runtime": {"instance_id": "a" * 64, "run_id": "b" * 32, "version": "0.4.2"},
    }).encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        assert webui_support._gateway_health_ready("127.0.0.1", port)
        assert webui_support._gateway_health_ready("127.0.0.1", port, expected_instance_id="a" * 64)
        assert not webui_support._gateway_health_ready("127.0.0.1", port, expected_instance_id="c" * 64)
    finally:
        server.shutdown()
        server.server_close()

    def _interrupt(_seconds: float) -> None:
        raise KeyboardInterrupt

    for idx, (lifetime, clients, expect_stopping) in enumerate(
        (
            ("on_demand", 1, True),
            ("explicit", 1, False),
            ("on_demand", 2, False),
        )
    ):
        case_dir = tmp_path / f"attach_{idx}"
        case_dir.mkdir()
        log_path = case_dir / "gateway.log"
        log_path.touch()
        output = StringIO()

        class _FakeRuntime:
            def status(self, _log=log_path, _lifetime=lifetime, _clients=clients):
                return SimpleNamespace(
                    running=True,
                    log_path=_log,
                    lifetime=_lifetime,
                    clients=_clients,
                )

        with monkeypatch.context() as mp:
            mp.setattr(webui_support, "console", Console(file=output, width=120))
            webui_support._attach_to_background_gateway(_FakeRuntime(), sleep=_interrupt)

        rendered = output.getvalue()
        label = f"{lifetime}/{clients}"
        if expect_stopping:
            assert "Stopping WebUI and gateway" in rendered, label
            assert "WebUI launcher detached" not in rendered, label
        else:
            assert "WebUI launcher detached" in rendered, label
            assert "continues running in the background" in rendered, label
            assert "Stopping WebUI and gateway" not in rendered, label


def test_gateway_instance_command_resolution_and_platform_quoting(
    monkeypatch,
    tmp_path: Path,
) -> None:
    unix_dir = tmp_path / "unix"
    venv_bin = unix_dir / "managed venv" / "bin"
    venv_bin.mkdir(parents=True)
    fake_python = venv_bin / "python"
    fake_python.write_text("", encoding="utf-8")
    fake_nanobot = venv_bin / "nanobot"
    fake_nanobot.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_nanobot.chmod(0o755)
    unix_config = unix_dir / "config.json"

    with monkeypatch.context() as mp:
        mp.setattr(webui_support.sys, "platform", "linux")
        mp.setattr(webui_support.sys, "executable", str(fake_python))
        mp.setattr(webui_support.shutil, "which", lambda _name: None)

        output = StringIO()
        mp.setattr(webui_support, "console", Console(file=output, width=40))
        config = Config(channels={"websocket": {"tokenIssueSecret": "fixture-secret"}})
        url = webui_support._webui_browser_url(config)
        webui_support._print_webui_ready(
            config, unix_config, url, workspace=None, dev=False, managed=True, detached=True,
        )

        lines = output.getvalue().splitlines()
        log_cmd = next(line.removeprefix("Logs: ") for line in lines if line.startswith("Logs: "))
        stop_cmd = next(
            line.removeprefix("Stop nanobot: ") for line in lines if line.startswith("Stop nanobot: ")
        )
        assert shlex.split(log_cmd) == [str(fake_nanobot), "gateway", "logs", "--config", str(unix_config)]
        assert shlex.split(stop_cmd) == [str(fake_nanobot), "gateway", "stop", "--config", str(unix_config)]

        fake_nanobot.unlink()
        module_cmd = webui_support._gateway_instance_command(
            "logs", config_path=unix_config, workspace=None,
        )
        assert shlex.split(module_cmd) == [
            str(fake_python), "-m", "nanobot", "gateway", "logs", "--config", str(unix_config),
        ]

    win_dir = tmp_path / "windows"
    scripts_dir = win_dir / "venv" / "Scripts"
    scripts_dir.mkdir(parents=True)
    win_python = scripts_dir / "python.exe"
    win_python.write_text("", encoding="utf-8")
    win_nanobot = scripts_dir / "nanobot.exe"
    win_nanobot.write_text("", encoding="utf-8")
    win_config = win_dir / "config.json"

    with monkeypatch.context() as mp:
        mp.setattr(webui_support.sys, "platform", "win32")
        mp.setattr(webui_support.sys, "executable", str(win_python))
        mp.setattr(webui_support.shutil, "which", lambda _name: None)

        cmd = webui_support._gateway_instance_command(
            "stop", config_path=win_config, workspace=None,
        )
    assert str(win_nanobot) in cmd
    assert "gateway stop --config" in cmd
    assert not cmd.startswith("'")


@pytest.fixture
def macos_url_services(monkeypatch):
    foundation = MagicMock()
    services = MagicMock()
    foundation.CFURLCreateWithBytes.return_value = 123
    services.LSOpenCFURLRef.return_value = 0

    def load(path):
        if path == "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation":
            return foundation
        assert path == "/System/Library/Frameworks/CoreServices.framework/CoreServices"
        return services

    monkeypatch.setattr(ctypes, "CDLL", load)
    monkeypatch.setattr(webui_support.sys, "platform", "darwin")
    monkeypatch.setenv("BROWSER", "unsafe-browser %s")
    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_kw: pytest.fail("URL reached subprocess")
    )
    monkeypatch.setattr(
        subprocess, "Popen", lambda *_a, **_kw: pytest.fail("URL reached process argv")
    )
    monkeypatch.setattr(
        webui_support.webbrowser, "open", lambda *_a, **_kw: pytest.fail("unsafe browser fallback")
    )
    return foundation, services


@pytest.mark.parametrize("url", [
    "http://127.0.0.1:8765/",
    "http://127.0.0.1:8765/#/?bootstrapSecret=synthetic-only",
    "http://localhost:5173/#/?bootstrapSecret=quote%22%27%24%28%29%26",
    "http://[::1]:8765/#/中文?bootstrapSecret=synthetic-only",
])
def test_macos_uses_os_url_events_without_process_arguments(macos_url_services, capsys, url):
    foundation, services = macos_url_services
    assert webui_support._launch_browser(url) is True
    encoded = url.encode("utf-8")
    foundation.CFURLCreateWithBytes.assert_called_once_with(
        None, encoded, len(encoded), 0x08000100, None
    )
    services.LSOpenCFURLRef.assert_called_once_with(123, None)
    foundation.CFRelease.assert_called_once_with(123)
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("failure", ["load", "symbol", "create", "open", "exception", "encoding"])
def test_macos_browser_failures_never_fall_back_or_log_url(
    macos_url_services, monkeypatch, capsys, failure,
):
    foundation, services = macos_url_services
    url = "http://localhost/#/?bootstrapSecret=synthetic-only"
    if failure in {"load", "symbol"}:
        error_type = OSError if failure == "load" else AttributeError
        monkeypatch.setattr(ctypes, "CDLL", MagicMock(side_effect=error_type(url)))
    elif failure == "create":
        foundation.CFURLCreateWithBytes.return_value = None
    elif failure == "open":
        services.LSOpenCFURLRef.return_value = -50
    elif failure == "exception":
        services.LSOpenCFURLRef.side_effect = OSError(url)
    else:
        url += "\ud800"
    assert webui_support._launch_browser(url) is False
    assert capsys.readouterr() == ("", "")
    if failure in {"open", "exception"}:
        foundation.CFRelease.assert_called_once_with(123)
    else:
        foundation.CFRelease.assert_not_called()


@pytest.mark.parametrize("launch_status, exit_code", [(0, 0), (-50, 3)])
def test_desktop_handoff_uses_the_protected_shared_launcher(
    macos_url_services, monkeypatch, capsys, launch_status, exit_code,
):
    foundation, services = macos_url_services
    services.LSOpenCFURLRef.return_value = launch_status
    url = "http://localhost:8765/#/?bootstrapSecret=synthetic-only"
    calls = []

    class Target:
        def request(self, operation):
            calls.append(operation)
            return desktop_target.DesktopReply(
                "ready", frozenset({"webui"}), url if operation == "webui" else None,
            )

    monkeypatch.setattr(desktop_target, "_interactive_shell", lambda: True)
    monkeypatch.setattr(desktop_target, "discover_desktop_target", Target)
    monkeypatch.setattr(desktop_target, "_choose_target", lambda _: "desktop")
    assert desktop_target.dispatch_bare_desktop_target(["webui"]) == exit_code
    assert calls == ["status", "webui"]
    assert foundation.CFURLCreateWithBytes.call_args.args[1] == url.encode()
    output = capsys.readouterr()
    assert "synthetic-only" not in output.out + output.err
    assert "Using current Python" not in output.out
