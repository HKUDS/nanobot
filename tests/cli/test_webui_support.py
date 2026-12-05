import os
import shlex
import sys
import webbrowser
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

import pytest
from rich.console import Console

from nanobot.cli import webui_support
from nanobot.cli.webui_support import _prepare_webui_bundle_for_gateway
from nanobot.config.schema import Config


@pytest.mark.parametrize("width", [32, 100])
def test_webui_ready_keeps_the_complete_login_url_copyable(monkeypatch, width: int) -> None:
    output = StringIO()
    monkeypatch.setattr(webui_support, "console", Console(file=output, width=width))
    monkeypatch.setattr(
        webui_support.shutil,
        "which",
        lambda name: "/usr/local/bin/nanobot" if name == "nanobot" else None,
    )
    password = "local/中文+#?" * 5
    config = Config(channels={"websocket": {"tokenIssueSecret": password}})
    url = webui_support._webui_browser_url(config)
    config_path = Path("/srv/nanobot/config.json")

    webui_support._print_webui_ready(
        config, config_path, url, workspace=None, dev=False, managed=True,
    )

    lines = output.getvalue().splitlines()
    assert f"http://127.0.0.1:8765/#/?bootstrapSecret={quote(password, safe='')}" in lines
    assert "Page: http://127.0.0.1:8765" in lines
    assert lines.index(url) < lines.index("Page: http://127.0.0.1:8765")
    assert lines[lines.index(url) - 1] == "Open in your browser:"
    assert output.getvalue().count("bootstrapSecret=") == 1
    assert "Open in your browser:" in output.getvalue()
    assert f"Config: {config_path}" in lines
    log_command = next(line.removeprefix("Logs: ") for line in lines if line.startswith("Logs: "))
    assert shlex.split(log_command, posix=sys.platform != "win32") == [
        "nanobot",
        "gateway",
        "logs",
        "--config",
        str(config_path),
    ]


def test_unix_browser_reports_delayed_launcher_failure_without_raw_output(monkeypatch, tmp_path, capfd) -> None:
    launcher = tmp_path / "failing_browser.py"
    launcher.write_text(
        "import sys, time\n"
        "time.sleep(0.1)\n"
        "print('launcher stdout: ' + sys.argv[-1])\n"
        "print('gio: ' + sys.argv[-1] + ': Operation not supported', file=sys.stderr)\n"
        "sys.exit(1)\n",
        encoding="utf-8",
    )
    browser = webbrowser.BackgroundBrowser([sys.executable, str(launcher), "%s"])
    monkeypatch.setattr(webui_support.sys, "platform", "linux")
    monkeypatch.delenv("WSL_DISTRO_NAME", raising=False)
    monkeypatch.delenv("BROWSER", raising=False)
    monkeypatch.setattr(webbrowser, "_tryorder", ["nanobot-test-browser"])
    monkeypatch.setattr(webui_support.webbrowser, "get", lambda _choice=None: browser)

    assert not webui_support._open_webui_browser(
        "http://127.0.0.1:8765/#/?bootstrapSecret=private-test-credential", wait=False,
    )

    captured = capfd.readouterr()
    assert "Could not open a browser automatically." in captured.out
    assert "Open the link above." in " ".join(captured.out.split())
    assert "private-test-credential" not in captured.out + captured.err
    assert "Operation not supported" not in captured.out + captured.err
    assert "launcher stdout" not in captured.out + captured.err


def test_unix_browser_preserves_custom_commands_and_candidate_order(monkeypatch, tmp_path) -> None:
    launcher = tmp_path / "custom browser.py"
    result = tmp_path / "received.txt"
    launcher.write_text(
        "import pathlib, sys\n"
        "pathlib.Path(sys.argv[1]).write_text(sys.argv[2], encoding='utf-8')\n",
        encoding="utf-8",
    )
    command = shlex.join([sys.executable, str(launcher), str(result), "%s"])
    monkeypatch.setenv("WSL_DISTRO_NAME", "Ubuntu")
    monkeypatch.setenv("BROWSER", f"unavailable-nanobot-test-browser{os.pathsep}{command}")
    monkeypatch.setenv("DISPLAY", "")
    monkeypatch.setenv("WAYLAND_DISPLAY", "")
    monkeypatch.setattr(webbrowser, "_tryorder", None)
    monkeypatch.setattr(webbrowser, "_browsers", {})
    monkeypatch.setattr(webui_support.sys, "platform", "linux")
    url = "http://127.0.0.1:8765/#/?bootstrapSecret=custom%20password"

    assert webui_support._launch_browser(url)
    assert result.read_text(encoding="utf-8") == url


@pytest.mark.parametrize("failure", ["missing", "exits"])
def test_unix_browser_falls_back_to_platform_browser(monkeypatch, tmp_path, capfd, failure) -> None:
    launcher = tmp_path / "browser.py"
    received = tmp_path / "received.txt"
    launcher.write_text(
        "import pathlib, sys\n"
        "if sys.argv[1] == 'fail':\n"
        "    print(sys.argv[-1], file=sys.stderr)\n"
        "    sys.exit(1)\n"
        "pathlib.Path(sys.argv[1]).write_text(sys.argv[2], encoding='utf-8')\n",
        encoding="utf-8",
    )
    selected = (
        "unavailable-nanobot-test-browser" if failure == "missing"
        else shlex.join([sys.executable, str(launcher), "fail", "%s"])
    )
    fallback = webbrowser.BackgroundBrowser([sys.executable, str(launcher), str(received), "%s"])
    register_standard = webbrowser.register_standard_browsers

    def register_browsers():
        register_standard()
        webbrowser.register("nanobot-test-platform-browser", None, fallback)

    monkeypatch.setenv("BROWSER", selected)
    monkeypatch.setenv("WSL_DISTRO_NAME", "Ubuntu")
    monkeypatch.setenv("DISPLAY", "")
    monkeypatch.setenv("WAYLAND_DISPLAY", "")
    monkeypatch.setenv("TERM", "")
    monkeypatch.setattr(webbrowser, "_tryorder", None)
    monkeypatch.setattr(webbrowser, "_browsers", {})
    monkeypatch.setattr(webbrowser, "register_standard_browsers", register_browsers)
    monkeypatch.setattr(webui_support.sys, "platform", "linux")
    url = "http://127.0.0.1:8765/#/?bootstrapSecret=private-test-credential"

    assert webui_support._launch_browser(url)
    assert received.read_text(encoding="utf-8") == url
    captured = capfd.readouterr()
    assert "private-test-credential" not in captured.out + captured.err


def test_unix_browser_keeps_native_controller_new_tab_behavior(monkeypatch) -> None:
    opened = []
    controller = SimpleNamespace(open=lambda url, **options: opened.append((url, options)) or True)
    monkeypatch.delenv("BROWSER", raising=False)
    monkeypatch.setattr(webbrowser, "_tryorder", ["nanobot-test-browser"])
    monkeypatch.setattr(webui_support.webbrowser, "get", lambda _choice=None: controller)

    assert webui_support._launch_unix_browser("http://127.0.0.1:8765/")
    assert opened == [("http://127.0.0.1:8765/", {"new": 2, "autoraise": True})]


@pytest.mark.parametrize(
    "mode",
    [
        pytest.param("warn", id="source_checkout_preserves_warn_only_gateway_startup"),
        pytest.param("skip", id="skip_mode_does_not_build_the_source_webui_bundle"),
    ],
)
def test_source_checkout_respects_webui_build_mode(monkeypatch, mode) -> None:
    modes: list[str] = []
    monkeypatch.setattr(
        "nanobot.cli.webui_support.inspect_webui_bundle",
        lambda: SimpleNamespace(source_available=True),
    )
    monkeypatch.setattr("nanobot.cli.webui_support._webui_channel_enabled", lambda _config: True)
    monkeypatch.setattr(
        "nanobot.cli.webui_support.ensure_webui_bundle",
        lambda **kwargs: modes.append(kwargs["mode"]),
    )

    _prepare_webui_bundle_for_gateway(Config(), mode=mode)

    assert modes == [mode]


def test_gateway_health_ready_rejects_foreign_instance_id() -> None:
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


@pytest.mark.parametrize("host", ["0.0.0.0", "::", "192.168.1.25"])
def test_ensure_local_webui_channel_preserves_explicit_non_loopback_host_on_port_change(
    host: str,
) -> None:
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

    assert changed is True
    websocket = config.channels.websocket
    assert websocket["host"] == host
    assert websocket["port"] == 9001
    assert websocket["tokenIssueSecret"] == "existing-secret"


def test_ensure_local_webui_channel_defaults_fresh_config_to_loopback() -> None:
    config = Config()

    changed = webui_support._ensure_local_webui_channel(config, port=9002, yes=True)

    assert changed is True
    websocket = config.channels.websocket
    assert websocket["enabled"] is True
    assert websocket["host"] == "127.0.0.1"
    assert websocket["port"] == 9002
    assert websocket["tokenIssueSecret"]


def test_attach_to_background_gateway_reports_stopping_for_sole_on_demand_client(
    monkeypatch,
    tmp_path: Path,
) -> None:
    output = StringIO()
    monkeypatch.setattr(webui_support, "console", Console(file=output, width=120))
    log_path = tmp_path / "gateway.log"
    log_path.touch()

    class _FakeRuntime:
        def status(self):
            return SimpleNamespace(
                running=True,
                log_path=log_path,
                lifetime="on_demand",
                clients=1,
            )

    def _interrupt(_seconds: float) -> None:
        raise KeyboardInterrupt

    webui_support._attach_to_background_gateway(_FakeRuntime(), sleep=_interrupt)

    rendered = output.getvalue()
    assert "Stopping WebUI and gateway" in rendered
    assert "WebUI launcher detached" not in rendered


@pytest.mark.parametrize(
    ("lifetime", "clients"),
    [
        ("explicit", 1),
        ("on_demand", 2),
    ],
)
def test_attach_to_background_gateway_reports_detached_when_gateway_keeps_running(
    monkeypatch,
    tmp_path: Path,
    lifetime: str,
    clients: int,
) -> None:
    output = StringIO()
    monkeypatch.setattr(webui_support, "console", Console(file=output, width=120))
    log_path = tmp_path / "gateway.log"
    log_path.touch()

    class _FakeRuntime:
        def status(self):
            return SimpleNamespace(
                running=True,
                log_path=log_path,
                lifetime=lifetime,
                clients=clients,
            )

    def _interrupt(_seconds: float) -> None:
        raise KeyboardInterrupt

    webui_support._attach_to_background_gateway(_FakeRuntime(), sleep=_interrupt)

    rendered = output.getvalue()
    assert "WebUI launcher detached" in rendered
    assert "continues running in the background" in rendered
    assert "Stopping WebUI and gateway" not in rendered


def test_print_webui_ready_distinguishes_stop_vs_detach_lifecycle(monkeypatch) -> None:
    config = Config(channels={"websocket": {"tokenIssueSecret": "fixture-secret"}})
    url = webui_support._webui_browser_url(config)
    config_path = Path("/srv/nanobot/config.json")
    monkeypatch.setattr(
        webui_support.shutil,
        "which",
        lambda name: "/usr/local/bin/nanobot" if name == "nanobot" else None,
    )

    stop_output = StringIO()
    monkeypatch.setattr(webui_support, "console", Console(file=stop_output, width=120))
    webui_support._print_webui_ready(
        config, config_path, url, workspace=None, dev=False, managed=True, stops_on_exit=True,
    )
    assert "Press Ctrl+C to stop WebUI and the gateway." in stop_output.getvalue()

    detach_output = StringIO()
    monkeypatch.setattr(webui_support, "console", Console(file=detach_output, width=120))
    webui_support._print_webui_ready(
        config, config_path, url, workspace=None, dev=False, managed=True, stops_on_exit=False,
    )
    assert "Press Ctrl+C to detach (gateway keeps running)." in detach_output.getvalue()


def test_print_foreground_port_conflict_distinguishes_ports_and_foreign_processes(
    monkeypatch,
) -> None:
    def render(**kwargs) -> str:
        output = StringIO()
        monkeypatch.setattr(webui_support, "console", Console(file=output, width=140))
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


def test_gateway_instance_command_uses_full_executable_path_when_nanobot_not_on_path(
    monkeypatch,
    tmp_path: Path,
) -> None:
    venv_bin = tmp_path / "managed venv" / "bin"
    venv_bin.mkdir(parents=True)
    fake_python = venv_bin / "python"
    fake_python.write_text("", encoding="utf-8")
    fake_nanobot = venv_bin / "nanobot"
    fake_nanobot.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_nanobot.chmod(0o755)
    config_path = tmp_path / "config.json"

    monkeypatch.setattr(webui_support.sys, "platform", "linux")
    monkeypatch.setattr(webui_support.sys, "executable", str(fake_python))
    monkeypatch.setattr(webui_support.shutil, "which", lambda _name: None)

    output = StringIO()
    monkeypatch.setattr(webui_support, "console", Console(file=output, width=40))
    config = Config(channels={"websocket": {"tokenIssueSecret": "fixture-secret"}})
    url = webui_support._webui_browser_url(config)
    webui_support._print_webui_ready(
        config, config_path, url, workspace=None, dev=False, managed=True, detached=True,
    )

    lines = output.getvalue().splitlines()
    log_cmd = next(line.removeprefix("Logs: ") for line in lines if line.startswith("Logs: "))
    stop_cmd = next(
        line.removeprefix("Stop nanobot: ") for line in lines if line.startswith("Stop nanobot: ")
    )
    assert shlex.split(log_cmd) == [str(fake_nanobot), "gateway", "logs", "--config", str(config_path)]
    assert shlex.split(stop_cmd) == [str(fake_nanobot), "gateway", "stop", "--config", str(config_path)]

    # Falls back to `python -m nanobot` when no sibling console script exists.
    fake_nanobot.unlink()
    module_cmd = webui_support._gateway_instance_command(
        "logs", config_path=config_path, workspace=None,
    )
    assert shlex.split(module_cmd) == [
        str(fake_python), "-m", "nanobot", "gateway", "logs", "--config", str(config_path),
    ]


def test_gateway_instance_command_formats_windows_paths_without_posix_single_quotes(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scripts_dir = tmp_path / "venv" / "Scripts"
    scripts_dir.mkdir(parents=True)
    fake_python = scripts_dir / "python.exe"
    fake_python.write_text("", encoding="utf-8")
    fake_nanobot = scripts_dir / "nanobot.exe"
    fake_nanobot.write_text("", encoding="utf-8")
    config_path = tmp_path / "config.json"

    monkeypatch.setattr(webui_support.sys, "platform", "win32")
    monkeypatch.setattr(webui_support.sys, "executable", str(fake_python))
    monkeypatch.setattr(webui_support.shutil, "which", lambda _name: None)

    cmd = webui_support._gateway_instance_command(
        "stop", config_path=config_path, workspace=None,
    )
    assert str(fake_nanobot) in cmd
    assert "gateway stop --config" in cmd
    assert not cmd.startswith("'")
