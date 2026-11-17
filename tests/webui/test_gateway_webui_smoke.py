from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import quote

import httpx
import pytest
import websockets
from aiohttp import web

from nanobot.config.loader import load_config
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import PENDING_USER_TURN_KEY, RUNTIME_CHECKPOINT_KEY
from nanobot.webui.local_client_assets import LocalClientAssets
from nanobot.webui.remote_proxy import RemoteProxy
from nanobot.webui.remote_ssh import Tunnel

_BOOTSTRAP_SECRET = "smoke-secret"


async def test_remote_proxy_with_real_gateway_chat_settings_and_renewal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Python CI runs from a clean source tree without a frontend build. Supply
    # this transport smoke's own local shell instead of relying on build leftovers.
    assets = tmp_path / "local-dist"
    assets.mkdir()
    shell = "<!doctype html><title>Local smoke client</title>"
    (assets / "index.html").write_text(shell, encoding="utf-8")
    monkeypatch.setattr("nanobot.webui.remote_proxy.LocalClientAssets", lambda: LocalClientAssets(assets))
    ws_port, gateway_port = _free_port(), _free_port()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config_path, log_path = tmp_path / "config.json", tmp_path / "gateway.log"
    _write_smoke_config(config_path, workspace=workspace, ws_port=ws_port, gateway_port=gateway_port)
    process = _start_gateway(config_path, log_path)
    proxy = None
    try:
        upstream = _wait_for_bootstrap(f"http://127.0.0.1:{ws_port}", process, log_path)
        # The real gateway already owns this private listener. SSH pipe ownership
        # and shutdown are exercised separately by test_remote_proxy/remote_tunnel.
        transport = MagicMock(spec=Tunnel, port=ws_port, active=True,
                              pause=AsyncMock(), close=AsyncMock())
        proxy = await RemoteProxy.open(transport, _BOOTSTRAP_SECRET, upstream["terminal"]["gatewayId"])
        async with httpx.AsyncClient(trust_env=False) as client:
            assert (await client.get(proxy.origin + "/")).text == shell
            first = (await client.get(proxy.origin + "/webui/bootstrap", headers={
                "X-Nanobot-Auth": proxy.secret,
            })).json()
            assert _BOOTSTRAP_SECRET not in json.dumps(first)
            async with websockets.connect(first["ws_url"] + "?token=" + first["token"] + "&client_id=proxy-smoke") as ws:
                assert (await _recv_until(ws, "ready"))["client_id"] == "proxy-smoke"
                await ws.send(json.dumps({"type": "new_chat"}))
                chat_id = (await _recv_until(ws, "attached"))["chat_id"]
                await _recv_until(ws, "session_updated")
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                         "content": "/model", "webui": True, "turn_id": "proxy-turn"}))
                assert "custom/smoke-model" in (await _recv_until(ws, "message"))["text"]
                await _recv_until(ws, "turn_end")
                await ws.send(json.dumps({"type": "webui_request", "request_id": "proxy-settings",
                                         "action": "settings.runtime_config.update",
                                         "payload": {"values": {"agents.defaults.max_tool_iterations": 2}}}))
                mutation = await _recv_until(ws, "webui_response")
                assert mutation["ok"] is True, mutation
                assert mutation["result"]["requires_restart"] is False
                assert load_config(config_path).agents.defaults.max_tool_iterations == 2
                # Change search while this exact chat/socket is active. /status reads
                # the running agent, not the WebUI's persisted settings payload.
                await ws.send(json.dumps({"type": "webui_request", "request_id": "live-search",
                                         "action": "settings.web_search.update",
                                         "payload": {"provider": "searxng", "base_url": "http://localhost:9", "use_jina_reader": False}}))
                saved = await _recv_until(ws, "webui_response")
                assert saved["ok"] and not saved["result"]["requires_restart"], saved
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                         "content": "/status", "webui": True, "turn_id": "after-save"}))
                assert "searxng" in (await _recv_until(ws, "message"))["text"].lower()
                # An atomic external edit goes through the same gateway coordinator.
                # Wait for its cold field to be observed rather than sleeping for a watcher tick.
                from nanobot.config.loader import save_config

                changed = load_config(config_path)
                changed.tools.web.search.provider = "duckduckgo"
                changed.gateway.port = _free_port()
                save_config(changed, config_path)
                async with asyncio.timeout(10):
                    while True:
                        state = (await client.get(proxy.origin + "/api/settings", headers={
                            "Authorization": "Bearer " + first["api_token"],
                        })).json()
                        if state["restart_required_reasons"] == ["gateway.port"]:
                            break
                        await asyncio.sleep(0.1)
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                         "content": "/status", "webui": True, "turn_id": "after-file-edit"}))
                assert "duckduckgo" in (await _recv_until(ws, "message"))["text"].lower()
                assert process.poll() is None
            renewed = (await client.get(proxy.origin + "/webui/bootstrap", headers={
                "X-Nanobot-Auth": proxy.secret,
            })).json()
            assert renewed["token"] != first["token"]
            response = await client.get(proxy.origin + "/api/sessions", headers={
                "Authorization": "Bearer " + renewed["api_token"],
            })
            assert f"websocket:{chat_id}" in {row["key"] for row in response.json()["sessions"]}
    finally:
        if proxy is not None:
            await proxy.close()
        _stop_gateway(process)


# Test-only injection: report locations without task names, frame data or source.
_TASK_DIAGNOSTICS = """
import asyncio, os, signal, sys
if sys.platform.startswith('linux') and os.name == 'posix':
    original_run = asyncio.run
    def diagnostic_run(coro, *args, **kwargs):
        async def wrapped():
            loop = asyncio.get_running_loop()
            def dump_tasks():
                with open(os.environ['SMOKE_TASK_DIAGNOSTICS'], 'w', encoding='utf-8') as output:
                    print('Gateway async task locations:', file=output)
                    for number, task in enumerate(asyncio.all_tasks(loop), 1):
                        for frame in task.get_stack():
                            code = frame.f_code
                            print(f'{number} {os.path.basename(code.co_filename)} {code.co_name} {frame.f_lineno}', file=output)
                    print('Gateway async task locations end', file=output)
            loop.add_signal_handler(signal.SIGUSR1, dump_tasks)
            return await coro
        return original_run(wrapped(), *args, **kwargs)
    asyncio.run = diagnostic_run
"""


async def _stop_inline_gateway(process: subprocess.Popen[bytes], *, diagnostics: Path, timeout: float = 30) -> None:
    if process.poll() is not None:
        return
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                       capture_output=True, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        process.terminate()
    try:
        await asyncio.to_thread(process.wait, timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            if sys.platform.startswith("linux") and os.name == "posix":
                try:
                    process.send_signal(signal.SIGUSR1)
                    await asyncio.to_thread(process.wait, timeout=1)
                except (ProcessLookupError, subprocess.TimeoutExpired):
                    pass
        finally:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            finally:
                await asyncio.to_thread(process.wait, timeout=10)
        if diagnostics.exists():
            print(diagnostics.read_text(encoding="utf-8"))
        stacks = diagnostics.with_name("gateway-stacks.log")
        if stacks.exists():
            frames = re.findall(r'File "[^"\n]*[/\\]([^/\\"\n]+)", line (\d+) in (\w+)',
                                stacks.read_text(encoding="utf-8"))
            print("Gateway shutdown stack locations:", frames[-80:])
        raise


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _write_smoke_config(path: Path, *, workspace: Path, ws_port: int, gateway_port: int) -> None:
    config = {
        "agents": {
            "defaults": {
                "workspace": str(workspace),
                "provider": "custom",
                "model": "custom/smoke-model",
                "maxToolIterations": 1,
                "dream": {"enabled": False},
            }
        },
        "providers": {
            "custom": {
                "apiKey": "smoke-no-external-call",
                "apiBase": "http://127.0.0.1:9/v1",
            }
        },
        "channels": {
            "websocket": {
                "enabled": True,
                "host": "127.0.0.1",
                "port": ws_port,
                "allowFrom": ["*"],
                "tokenIssueSecret": _BOOTSTRAP_SECRET,
            }
        },
        "gateway": {
            "host": "127.0.0.1",
            "port": gateway_port,
            "heartbeat": {"enabled": False},
        },
    }
    path.write_text(json.dumps(config), encoding="utf-8")


def test_two_home_webuis_open_and_stop_independently(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from concurrent.futures import ThreadPoolExecutor

    from nanobot.gateway.runtime import GatewayRuntime
    from nanobot.update_profiles import inspect_profiles

    # Both children publish receipts to this installation inventory, not the user's.
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))

    def cli(home: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-m", "nanobot", "--home", str(home), *args],
            cwd=Path(__file__).resolve().parents[2], capture_output=True, text=True, encoding="utf-8", timeout=60,
            env={**os.environ, "NO_COLOR": "1",
                 "NANOBOT_SKIP_WEBUI_BUILD": "1", "PYTHONIOENCODING": "utf-8"},
        )

    async def stop_from_webui(page: str) -> None:
        boot = _get_bootstrap(page + "/webui/bootstrap")
        assert "webui.gateway-stop.v1" in boot["terminal"]["webui"]["capabilities"]
        async with websockets.connect(f'{boot["ws_url"]}?token={boot["token"]}&client_id=stop-smoke') as ws:
            await _recv_until(ws, "ready")
            await ws.send(json.dumps({"type": "webui_request", "request_id": "stop",
                                      "action": "gateway.stop", "payload": {}}))
            ack = await _recv_until(ws, "webui_response")
            assert ack["ok"] and ack["result"]["status"] == "stopping", ack
            await asyncio.wait_for(ws.wait_closed(), timeout=30)

    homes = [tmp_path / "one", tmp_path / "two"]
    launch = ["webui", "--yes", "--detach", "--no-open", "--no-dock"]
    with socket.create_server(("127.0.0.1", 0)) as health, socket.create_server(("127.0.0.1", 0)) as webui:
        ports = {"gateway_port": health.getsockname()[1], "ws_port": webui.getsockname()[1]}
        for home in homes:
            home.mkdir()
        custom = tmp_path / "settings.json"
        workspace = tmp_path / "worktree"
        _write_smoke_config(homes[0] / "config.json", workspace=homes[0] / "workspace", **ports)
        _write_smoke_config(custom, workspace=tmp_path / "config-default", **ports)
        original_config = custom.read_bytes()
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(cli, homes[0], *launch)
                second = pool.submit(cli, homes[1], *launch, "--config", str(custom), "--workspace", str(workspace))
                opened = [first.result(), second.result()]
            for result in opened:
                assert result.returncode == 0, result.stdout + result.stderr
            pages = [re.search(r"Page: (http://\S+)", result.stdout)[1] for result in opened]
            receipts = {Path(p.receipt.home): p.receipt for p in inspect_profiles(sys.prefix)}
            assert set(receipts) == set(homes)
            actual_ports = set()
            for home, page in zip(homes, pages, strict=True):
                receipt = receipts[home]
                status = GatewayRuntime(paths=receipt.runtime_paths).status()
                url = httpx.URL(page)
                assert url.host == "127.0.0.1"
                assert status.ready and status.port == receipt.port and status.webui_port == url.port
                actual_ports.update((receipt.port, url.port))
                bootstrap = _get_bootstrap(page + "/webui/bootstrap")
                assert httpx.URL(bootstrap["ws_url"]).port == url.port
            assert len(actual_ports) == 4 and actual_ports.isdisjoint(ports.values())
            reopened = cli(homes[1], *launch)
            assert reopened.returncode == 0 and pages[1] in reopened.stdout
            refused = cli(homes[1], *launch, "--port", str(ports["ws_port"]))
            assert refused.returncode == 2 and "bootstrapSecret" not in refused.stdout
            assert cli(homes[1], *launch, "--workspace", str(tmp_path / "other")).returncode == 2
            assert not (homes[1] / "config.json").exists()
            second_runtime = GatewayRuntime(paths=receipts[homes[1]].runtime_paths)
            asyncio.run(stop_from_webui(pages[1]))
            deadline = time.monotonic() + 30
            while second_runtime.status().running and time.monotonic() < deadline:
                time.sleep(0.1)
            assert not second_runtime.status().running
            assert GatewayRuntime(paths=receipts[homes[0]].runtime_paths).status().ready
            # A failed launch with different selectors must not replace the last working ones.
            rejected = cli(homes[1], "gateway", "--foreground", "--port", str(ports["gateway_port"]),
                           "--config", str(homes[0] / "config.json"))
            assert rejected.returncode == 1 and "bind failed" in rejected.stdout
            # A busy pinned --port must fail without mutating the external shared config.
            busy_pin = cli(homes[1], *launch, "--port", str(ports["ws_port"]))
            assert busy_pin.returncode == 1 and custom.read_bytes() == original_config
            inspected = cli(homes[1], "status")
            assert inspected.returncode == 0 and str(custom) in inspected.stdout and str(workspace) in inspected.stdout
            # A cold launch from the home alone must still use both overrides.
            marker = workspace / "AGENTS.md"
            marker.unlink()
            cold = cli(homes[1], *launch)
            assert cold.returncode == 0, cold.stderr
            status = second_runtime.status()
            assert status.ready and (status.config_path, status.workspace) == (str(custom), str(workspace))
            assert marker.is_file()
            cold_page = re.search(r"Page: (http://\S+)", cold.stdout)[1]
            assert httpx.URL(cold_page).port == status.webui_port
            assert _get_bootstrap(cold_page + "/webui/bootstrap")["model_name"] == "custom/smoke-model"
            assert custom.read_bytes() == original_config
            assert not (homes[1] / "config.json").exists()
            # A pinned --port on a home must bind that port without rewriting the external config.
            assert cli(homes[1], "gateway", "stop").returncode == 0
            with socket.socket() as free:
                free.bind(("127.0.0.1", 0))
                pinned_port = free.getsockname()[1]
            pinned = cli(homes[1], *launch, "--port", str(pinned_port))
            assert pinned.returncode == 0, pinned.stdout + pinned.stderr
            status = second_runtime.status()
            assert status.ready and status.webui_port == pinned_port
            assert custom.read_bytes() == original_config
            assert _get_bootstrap(pages[0] + "/webui/bootstrap")["model_name"] == "custom/smoke-model"
            for foreign in (health, webui):
                foreign.setblocking(False)
                with pytest.raises(BlockingIOError):
                    foreign.accept()  # Not even a readiness probe reached either configured listener.
        finally:
            for home in homes:
                cli(home, "gateway", "stop")


def _start_gateway(config_path: Path, log_path: Path) -> subprocess.Popen[bytes]:
    log_file = log_path.open("wb")
    try:
        process = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "nanobot",
                "gateway",
                "--config",
                str(config_path),
            ],
            cwd=Path(__file__).resolve().parents[2],
            stdout=log_file,
            stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0,
        )
    finally:
        log_file.close()
    return process


def _stop_gateway(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    if sys.platform == "win32":
        # Target only this gateway's console group and let it close its SQLite worker.
        # TerminateProcess also races the child behind a venv's Python launcher.
        process.send_signal(signal.CTRL_BREAK_EVENT)
    else:
        process.terminate()
    try:
        returncode = process.wait(timeout=30)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=10)
        pytest.fail("gateway did not shut down gracefully within 30s")
    if returncode != 0:
        message = f"gateway shutdown failed with exit code {returncode}"
        # Called from finally: keep the original smoke failure as pytest's headline.
        if (failure := sys.exception()) is not None:
            failure.add_note(message)
        else:
            raise AssertionError(message)


def _get_json(url: str, *, token: str | None = None) -> dict:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    response = httpx.get(url, headers=headers, timeout=5.0, trust_env=False)
    response.raise_for_status()
    return response.json()


def _get_bootstrap(url: str) -> dict:
    response = httpx.get(
        url,
        headers={"X-Nanobot-Auth": _BOOTSTRAP_SECRET},
        timeout=5.0,
        trust_env=False,
    )
    response.raise_for_status()
    return response.json()


def _wait_for_bootstrap(base_url: str, process: subprocess.Popen[bytes], log_path: Path) -> dict:
    # On shared Windows runners a cold gateway can still be starting after 20s.
    deadline = time.monotonic() + (60 if sys.platform == "win32" else 20)
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if process.poll() is not None:
            break
        try:
            return _get_bootstrap(f"{base_url}/webui/bootstrap")
        except (httpx.HTTPError, OSError) as exc:
            last_error = exc
            time.sleep(0.2)
    logs = log_path.read_text(encoding="utf-8", errors="replace")
    raise AssertionError(f"gateway did not start; last_error={last_error!r}\n{logs}")


async def _recv_until(ws: websockets.WebSocketClientProtocol, event: str) -> dict:
    try:
        async with asyncio.timeout(20):
            while True:
                payload = json.loads(await ws.recv())
                if payload.get("event") == event:
                    return payload
    except TimeoutError as exc:
        raise AssertionError(f"websocket event {event!r} was not received within 20s") from exc


@pytest.mark.asyncio
async def test_gateway_webui_bootstrap_message_and_thread_hydration(tmp_path: Path) -> None:
    ws_port = _free_port()
    gateway_port = _free_port()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config_path = tmp_path / "config.json"
    log_path = tmp_path / "gateway.log"
    _write_smoke_config(
        config_path,
        workspace=workspace,
        ws_port=ws_port,
        gateway_port=gateway_port,
    )

    legacy_config = json.loads(config_path.read_text(encoding="utf-8"))
    legacy_config["api"] = {"host": "0.0.0.0", "apiKey": "${RETIRED_SMOKE_TOKEN}"}
    config_path.write_text(json.dumps(legacy_config), encoding="utf-8")
    before = config_path.read_bytes()

    process = _start_gateway(config_path, log_path)
    base_url = f"http://127.0.0.1:{ws_port}"
    try:
        bootstrap = _wait_for_bootstrap(base_url, process, log_path)
        assert bootstrap["model_name"] == "custom/smoke-model"

        ws_url = f'{bootstrap["ws_url"]}?token={bootstrap["token"]}&client_id=smoke'
        async with websockets.connect(ws_url) as ws:
            ready = await _recv_until(ws, "ready")
            assert ready["client_id"] == "smoke"

            await ws.send(json.dumps({
                "type": "webui_request", "request_id": "old-api-start",
                "action": "settings.api_service.start",
                "payload": {"host": "127.0.0.1", "port": _free_port(), "timeout": 120},
            }))
            rejected = await _recv_until(ws, "webui_response")
            assert rejected["request_id"] == "old-api-start"
            assert rejected["ok"] is False and rejected["error"]["status"] == 404
            assert config_path.read_bytes() == before

            await ws.send(json.dumps({"type": "new_chat"}))
            attached = await _recv_until(ws, "attached")
            chat_id = attached["chat_id"]
            await _recv_until(ws, "session_updated")

            await ws.send(json.dumps({
                "type": "message",
                "chat_id": chat_id,
                "content": "/model",
                "webui": True,
                "turn_id": "smoke-turn",
            }))
            answer = await _recv_until(ws, "message")
            assert "Current model: `custom/smoke-model`" in answer["text"]
            assert "render_as" not in answer  # Keep the model's inline code as Markdown.
            await _recv_until(ws, "turn_end")

            await ws.send(json.dumps({
                "type": "message", "chat_id": chat_id, "content": "/help", "webui": True, "turn_id": "help-turn", "locale": "fr",
            }))
            help_reply = await _recv_until(ws, "message")
            assert "Commandes nanobot" in help_reply["text"]
            assert help_reply["side_channel"] is True
            assert "/model [preset]" in help_reply["text"] and "/dream-prompt [init]" in help_reply["text"]
            assert not any(row.startswith("/skill ") for row in help_reply["text"].splitlines())
            assert help_reply["render_as"] == "text"
            await _recv_until(ws, "turn_end")

            await ws.send(json.dumps({
                "type": "message",
                "chat_id": chat_id,
                "content": "!echo shell-ok",
                "webui": True,
                "user_shell": True,
                "turn_id": "shell-turn",
            }))
            shell = await _recv_until(ws, "message")
            assert shell["text"].splitlines()[0] == "shell-ok"
            assert "Exit code: 0" in shell["text"]
            assert shell["render_as"] == "text"
            assert shell["turn_id"] == "shell-turn"
            await _recv_until(ws, "turn_end")

        api_token = _wait_for_bootstrap(base_url, process, log_path)["api_token"]
        sessions = _get_json(f"{base_url}/api/sessions", token=api_token)
        key = f"websocket:{chat_id}"
        assert key in {row["key"] for row in sessions["sessions"]}

        encoded_key = quote(key, safe="")
        thread = _get_json(
            f"{base_url}/api/sessions/{encoded_key}/webui-thread",
            token=api_token,
        )
        contents = [
            str(event.get("text") or "")
            for event in thread["events"]
            if event.get("event") in {"user_message", "message", "stream_end"}
        ]
        assert "/model" in contents
        assert any("Current model: `custom/smoke-model`" in text for text in contents)
        assert "!echo shell-ok" in contents
        assert shell["text"] in contents
        [help_history] = [event for event in thread["events"] if event.get("event") == "message"
                          and event.get("turn_id") == "help-turn"]
        assert help_history["text"] == help_reply["text"]
        assert help_history["render_as"] == "text"
        assert help_history["side_channel"] is True
        [shell_history] = [event for event in thread["events"] if event.get("event") == "message"
                           and event.get("turn_id") == "shell-turn"]
        assert shell_history["text"] == shell["text"]
        assert shell_history["render_as"] == shell["render_as"]
    finally:
        _stop_gateway(process)


@pytest.mark.asyncio
async def test_desktop_terminal_identity_and_independent_client_lifetime(tmp_path: Path) -> None:
    ws_port, gateway_port = _free_port(), _free_port()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config_path, log_path = tmp_path / "config.json", tmp_path / "gateway.log"
    _write_smoke_config(config_path, workspace=workspace, ws_port=ws_port, gateway_port=gateway_port)
    process = _start_gateway(config_path, log_path)
    base_url = f"http://127.0.0.1:{ws_port}"
    try:
        first = _wait_for_bootstrap(base_url, process, log_path)
        terminal = first["terminal"]
        assert terminal["protocolVersion"] == 1
        unauthenticated = httpx.get(f"{base_url}/webui/terminal", trust_env=False)
        assert unauthenticated.status_code == 401
        probe = _get_bootstrap(f"{base_url}/webui/terminal")
        assert probe == terminal
        second = _get_bootstrap(f"{base_url}/webui/bootstrap")
        assert second["terminal"] == terminal
        identity_query = f'&terminal_protocol=1&terminal_instance={terminal["gatewayId"]}'
        first_url = f'{first["ws_url"]}?token={first["token"]}&client_id=terminal-one'
        with pytest.raises(websockets.exceptions.InvalidStatus) as wrong:
            async with websockets.connect(first_url + "&terminal_protocol=1&terminal_instance=wrong"):
                pytest.fail("Wrong gateway identity accepted")
        assert wrong.value.response.status_code == 409
        async with websockets.connect(first_url + identity_query) as one:
            assert (await _recv_until(one, "ready"))["terminal"] == terminal
            second_url = f'{second["ws_url"]}?token={second["token"]}&client_id=terminal-two'
            async with websockets.connect(second_url + identity_query) as two:
                assert (await _recv_until(two, "ready"))["terminal"] == terminal
                await one.close()
                await two.send(json.dumps({"type": "new_chat"}))
                chat_id = (await _recv_until(two, "attached"))["chat_id"]
                await two.send(json.dumps({"type": "message", "chat_id": chat_id,
                    "content": "/model", "webui": True, "turn_id": "terminal-model"}))
                assert "custom/smoke-model" in (await _recv_until(two, "message"))["text"]
                await _recv_until(two, "turn_end")
        assert process.poll() is None
        after = _get_bootstrap(f"{base_url}/webui/bootstrap")
        assert after["terminal"] == terminal
        async with websockets.connect(f'{after["ws_url"]}?token={after["token"]}&client_id=browser') as browser:
            assert "terminal" not in await _recv_until(browser, "ready")
    finally:
        _stop_gateway(process)


def test_gateway_restart_restores_a_completed_answer_without_replaying_model(
    tmp_path: Path,
) -> None:
    ws_port = _free_port()
    gateway_port = _free_port()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config_path = tmp_path / "config.json"
    first_log = tmp_path / "gateway-first.log"
    second_log = tmp_path / "gateway-second.log"
    _write_smoke_config(
        config_path,
        workspace=workspace,
        ws_port=ws_port,
        gateway_port=gateway_port,
    )
    base_url = f"http://127.0.0.1:{ws_port}"

    first = _start_gateway(config_path, first_log)
    try:
        _wait_for_bootstrap(base_url, first, first_log)
    finally:
        _stop_gateway(first)

    sessions_root = tmp_path / "sessions"
    sessions = SessionManager(workspace, sessions_root=sessions_root)
    session = sessions.get_or_create("websocket:recovery-smoke")
    session.messages.append({"role": "user", "content": "recover this answer"})
    session.metadata["webui"] = True
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "final_response",
        "assistant_message": {
            "role": "assistant",
            "content": "restored without another model request",
        },
        "completed_tool_results": [],
        "pending_tool_calls": [],
    }
    sessions.save(session)

    second = _start_gateway(config_path, second_log)
    try:
        bootstrap = _wait_for_bootstrap(base_url, second, second_log)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            restored = SessionManager(
                workspace,
                sessions_root=sessions_root,
            ).get_or_create("websocket:recovery-smoke")
            if any(
                message.get("content") == "restored without another model request"
                for message in restored.messages
            ):
                break
            time.sleep(0.1)
        else:
            logs = second_log.read_text(encoding="utf-8", errors="replace")
            raise AssertionError(f"answer was not recovered after restart\n{logs}")

        assert PENDING_USER_TURN_KEY not in restored.metadata
        assert RUNTIME_CHECKPOINT_KEY not in restored.metadata
        assert restored.metadata["webui_recovery"]["reason"] == "answer_restored"

        async def assert_attach_state() -> None:
            ws_url = f'{bootstrap["ws_url"]}?token={bootstrap["token"]}&client_id=recovery-smoke'
            async with websockets.connect(ws_url) as ws:
                await _recv_until(ws, "ready")
                await ws.send(json.dumps({"type": "attach", "chat_id": "recovery-smoke"}))
                attached = await _recv_until(ws, "attached")
                assert attached["recovery_state"]["status"] == "recovered"
                assert attached["recovery_state"]["reason"] == "answer_restored"

        asyncio.run(assert_attach_state())
    finally:
        _stop_gateway(second)


@pytest.mark.parametrize("ending", ["complete", "stop", "length"])
async def test_real_gateway_goal_single_run_and_stop(tmp_path: Path, ending: str) -> None:
    """Exercise the actual gateway and WebSocket with a synthetic local model."""
    stop_during_checkpoint = ending == "stop"
    checkpoint_waiting = asyncio.Event()
    release_checkpoint = asyncio.Event()
    closing_request = asyncio.Event()
    release_close = asyncio.Event()
    requests: list[dict] = []

    async def barrier(_request: web.Request) -> web.Response:
        checkpoint_waiting.set()
        await release_checkpoint.wait()
        return web.Response(text="ready")

    async def model(request: web.Request) -> web.StreamResponse:
        payload = await request.json()
        is_title = any(
            "You write short, neutral chat titles" in str(message.get("content"))
            for message in payload.get("messages", [])
        )
        if is_title:
            text, reason, tool = "Synthetic goal", "stop", None
        else:
            requests.append(payload)
            number = len(requests)
            text, reason, tool = None, "tool_calls", None
            if number == 1:
                tool = ("create_goal", {"objective": "Verify the synthetic task."})
            elif number <= 16:
                tool = ("list_dir", {"path": "."})
            elif ending == "length":
                if number <= 20:
                    text, reason = "Partial work." if number == 17 else "", "length"
                elif number == 21:
                    assert "What is the status?" in str(payload["messages"])
                    text, reason = "The goal is blocked.", "stop"
                elif number == 22:
                    assert "Please resume the goal" in str(payload["messages"])
                    tool = ("update_goal", {"action": "resume"})
                elif number == 23:
                    tool = ("update_goal", {"action": "complete", "recap": "Verified after resuming."})
                else:
                    assert number == 24
                    text, reason = "Verified after resuming.", "stop"
            elif stop_during_checkpoint:
                assert number == 17
                assert "Handle this independent input" in str(payload["messages"])
                text, reason = "Handled independent input.", "content_filter"
            elif number == 17:
                closing_request.set()
                await release_close.wait()
                tool = ("update_goal", {"action": "complete", "recap": "Verified."})
            else:
                assert number == 18 and not payload.get("tools")
                text, reason = "Verified.", "stop"
        message: dict = {"role": "assistant", "content": text}
        if tool is not None:
            message["tool_calls"] = [{
                "id": f"call-{len(requests)}", "type": "function",
                "function": {"name": tool[0], "arguments": json.dumps(tool[1])},
            }]
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        if not payload.get("stream"):
            return web.json_response({
                "id": "synthetic", "object": "chat.completion", "created": 1,
                "model": "smoke-model", "choices": [{"index": 0, "message": message, "finish_reason": reason}],
                "usage": usage,
            })
        delta: dict = {"role": "assistant"}
        if text is not None:
            delta["content"] = text
        if tool is not None:
            delta["tool_calls"] = [{"index": 0, **message["tool_calls"][0]}]
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for choice in (
            {"index": 0, "delta": delta, "finish_reason": None},
            {"index": 0, "delta": {}, "finish_reason": reason},
        ):
            chunk = {"id": "synthetic", "object": "chat.completion.chunk", "created": 1,
                     "model": "smoke-model", "choices": [choice], "usage": usage}
            await response.write(f"data: {json.dumps(chunk)}\n\n".encode())
        await response.write(b"data: [DONE]\n\n")
        return response

    app = web.Application()
    app.router.add_get("/barrier", barrier)
    app.router.add_post("/v1/chat/completions", model)
    server = web.AppRunner(app)
    await server.setup()
    site = web.TCPSite(server, "127.0.0.1", 0)
    await site.start()
    assert site._server is not None and site._server.sockets  # noqa: SLF001
    model_port = site._server.sockets[0].getsockname()[1]  # noqa: SLF001
    ws_port, gateway_port = _free_port(), _free_port()
    home, workspace = tmp_path / "home", tmp_path / "workspace"
    home.mkdir()
    workspace.mkdir()
    config_path, log_path = tmp_path / "config.json", tmp_path / "gateway.log"
    _write_smoke_config(config_path, workspace=workspace, ws_port=ws_port, gateway_port=gateway_port)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    config["providers"]["custom"]["apiBase"] = f"http://127.0.0.1:{model_port}/v1"
    config_path.write_text(json.dumps(config), encoding="utf-8")
    launcher = _TASK_DIAGNOSTICS + """
import asyncio, faulthandler, httpx, sys
from pathlib import Path
from nanobot.session.state import SessionState
original = SessionState.checkpoint_view
barrier_url = sys.argv[3]
held = False
async def checkpoint(self, session, payload):
    global held
    await original(self, session, payload)
    results = payload.get('completed_tool_results', [])
    if barrier_url and not held and results and results[-1].get('tool_call_id') == 'call-16':
        held = True
        async with httpx.AsyncClient(trust_env=False, timeout=20) as client:
            response = await client.get(barrier_url)
            response.raise_for_status()
        await asyncio.Event().wait()
SessionState.checkpoint_view = checkpoint
home, config = sys.argv[1:3]
sys.argv = ['nanobot', '--home', home, 'gateway', '--config', config]
from nanobot.cli.entry import main
with Path(config).with_name('gateway-stacks.log').open('w') as stacks:
    faulthandler.dump_traceback_later(10, repeat=True, file=stacks)
    try:
        main()
    finally:
        faulthandler.cancel_dump_traceback_later()
"""
    env = {key: value for key, value in os.environ.items() if not key.startswith("NANOBOT_")}
    env.update({"HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home),
                "LOCALAPPDATA": str(home), "TMP": str(tmp_path), "TEMP": str(tmp_path),
                "NO_PROXY": "localhost,127.0.0.1", "no_proxy": "localhost,127.0.0.1"})
    diagnostics = tmp_path / "gateway-tasks.log"
    env["SMOKE_TASK_DIAGNOSTICS"] = str(diagnostics)
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    process = None
    try:
        with log_path.open("wb") as log:
            process = subprocess.Popen(
                [sys.executable, "-c", launcher, str(home), str(config_path),
                 f"http://127.0.0.1:{model_port}/barrier" if stop_during_checkpoint else ""],
                cwd=Path(__file__).resolve().parents[2], env=env, stdout=log,
                stderr=subprocess.STDOUT, creationflags=creationflags,
            )
        bootstrap = await asyncio.to_thread(
            _wait_for_bootstrap, f"http://127.0.0.1:{ws_port}", process, log_path,
        )
        async with websockets.connect(bootstrap["ws_url"] + "?token=" + bootstrap["token"] + "&client_id=goal-e2e") as ws:
            await _recv_until(ws, "ready")
            await ws.send(json.dumps({"type": "new_chat"}))
            chat_id = (await _recv_until(ws, "attached"))["chat_id"]
            await _recv_until(ws, "session_updated")
            await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                      "content": "/goal Verify the synthetic task",
                                      "webui": True, "turn_id": "goal-e2e"}))
            events: list[dict] = []

            async def receive_until(predicate):
                async with asyncio.timeout(20):
                    while True:
                        event = json.loads(await ws.recv())
                        events.append(event)
                        if predicate(event):
                            return event

            # Bound each model round, not all 16 durable rounds with one deadline.
            # Drain the real client while the gateway advances to the stop barrier.
            for request_count in range(1, 17):
                await receive_until(lambda event: (
                    event.get("event") == "model_request"
                    and event.get("phase") == "completed"
                    and event.get("usage", {}).get("request_count") == request_count
                ))

            if stop_during_checkpoint:
                await asyncio.wait_for(checkpoint_waiting.wait(), 20)
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                          "content": "/stop", "webui": True, "turn_id": "stop-e2e"}))
                end = await receive_until(lambda event: event.get("event") == "turn_end")
                assert end["outcome"] == "cancelled" and end["turn_id"] == "goal-e2e"
                assert end["goal_state"]["status"] == "active"
                await receive_until(lambda event: event.get("event") == "goal_status" and event.get("status") == "idle")
                assert len(requests) == 16
                running = [event for event in events if event.get("event") == "goal_status" and event.get("status") == "running"]
                # Submitting Stop hydrates the current status before cancellation.
                assert {event.get("turn_id") for event in running} == {"goal-e2e"}
                assert running[0]["started_at"] > 0
                assert len({event["started_at"] for event in running}) == 1
                assert sum(event.get("event") == "turn_end" for event in events) == 1
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                          "content": "Handle this independent input", "webui": True,
                                          "turn_id": "follow-up"}))
                followup = await receive_until(lambda event: event.get("event") == "turn_end")
                assert followup.get("turn_id") == "follow-up"
                assert len(requests) == 17
                assert followup["outcome"] == "failed"
                assert followup["goal_state"]["status"] == "blocked"
                assert not any(event.get("event") == "message" and event.get("turn_id") == "stop-e2e" for event in events)
                # A reloaded client needs only turn_end, not model telemetry or a stop receipt.
                history_url = f"http://127.0.0.1:{ws_port}/api/sessions/{quote('websocket:' + chat_id, safe='')}/webui-thread"
                async with httpx.AsyncClient(trust_env=False) as client:
                    history = await client.get(history_url, headers={"Authorization": f"Bearer {bootstrap['api_token']}"})
                    history.raise_for_status()
                replay = history.json()["events"]
                assert not any(event.get("turn_id") == "stop-e2e" for event in replay)
                assert [(event["turn_id"], event.get("outcome", "completed")) for event in replay
                        if event["event"] == "turn_end"] == [("goal-e2e", "cancelled"), ("follow-up", "failed")]
            elif ending == "length":
                end = await receive_until(lambda event: event.get("event") == "turn_end")
                assert end["outcome"] == "failed"
                assert end["goal_state"]["status"] == "blocked"
                assert "output limit" in end["goal_state"]["recap"]
                assert len(requests) == 20
                await receive_until(lambda event: event.get("event") == "goal_status" and event.get("status") == "idle")
                state_changes = [event["goal_state"] for event in events if event.get("event") == "goal_state"]
                assert any(state.get("status") == "blocked" for state in state_changes)
                reconnect_bootstrap = await asyncio.to_thread(_get_bootstrap, f"http://127.0.0.1:{ws_port}/webui/bootstrap")
                async with websockets.connect(reconnect_bootstrap["ws_url"] + "?token=" + reconnect_bootstrap["token"] + "&client_id=blocked-reconnect") as reconnected:
                    await _recv_until(reconnected, "ready")
                    await reconnected.send(json.dumps({"type": "attach", "chat_id": chat_id}))
                    await _recv_until(reconnected, "attached")
                    state = await _recv_until(reconnected, "goal_state")
                    assert state["goal_state"] == end["goal_state"]
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                          "content": "What is the status?", "webui": True,
                                          "turn_id": "status-question"}))
                status_end = await receive_until(lambda event: event.get("event") == "turn_end")
                assert status_end["goal_state"]["status"] == "blocked"
                assert len(requests) == 21
                await receive_until(lambda event: event.get("event") == "goal_status" and event.get("status") == "idle")
                await ws.send(json.dumps({"type": "message", "chat_id": chat_id,
                                          "content": "Please resume the goal", "webui": True,
                                          "turn_id": "resume-goal"}))
                resumed = await receive_until(lambda event: (
                    event.get("event") == "goal_state" and event.get("goal_state", {}).get("active")
                ))
                assert resumed["goal_state"]["objective"] == "Verify the synthetic task."
                resumed_end = await receive_until(lambda event: event.get("event") == "turn_end")
                assert resumed_end.get("outcome", "completed") == "completed"
                assert resumed_end["turn_id"] == "resume-goal"
                assert not resumed_end["goal_state"]["active"]
                assert len(requests) == 24
            else:
                await asyncio.wait_for(closing_request.wait(), 20)
                waiting = await receive_until(lambda event: (
                    event.get("event") == "model_request"
                    and event.get("phase") == "started"
                    and event.get("usage", {}).get("request_count") == 16
                ))
                assert waiting["usage"]["context_tokens"] == 10
                assert len(waiting["round_usages"]) == 8
                assert not any(event.get("event") == "turn_end" for event in events)
                history_url = f"http://127.0.0.1:{ws_port}/api/sessions/{quote('websocket:' + chat_id, safe='')}/webui-thread"
                headers = {"Authorization": f"Bearer {bootstrap['api_token']}"}
                async with httpx.AsyncClient(trust_env=False) as client:
                    modern = await client.get(history_url, params={"include_model_requests": "1"}, headers=headers)
                    modern.raise_for_status()
                    persisted = [event for event in modern.json()["events"] if event["event"] == "model_request"]
                    assert persisted[-1]["request_id"] == waiting["request_id"]
                    assert persisted[-1]["usage"] == waiting["usage"]
                    legacy = await client.get(history_url, headers={**headers, "If-None-Match": modern.headers["etag"]})
                    assert legacy.status_code == 200
                    assert not any(event["event"] == "model_request" for event in legacy.json()["events"])
                release_close.set()
                end = await receive_until(lambda event: event.get("event") == "turn_end")
                assert end.get("turn_id") == "goal-e2e"
                assert not end["goal_state"]["active"]
                assert len(requests) == 18
                await receive_until(lambda event: event.get("event") == "goal_status" and event.get("status") == "idle")
                assert sum(event.get("event") == "goal_status" and event.get("status") == "running" for event in events) == 1
                assert sum(event.get("event") == "turn_end" for event in events) == 1
                assert any(event.get("event") == "goal_state" and event.get("goal_state", {}).get("active") for event in events)
                reconnect_bootstrap = await asyncio.to_thread(_get_bootstrap, f"http://127.0.0.1:{ws_port}/webui/bootstrap")
                async with websockets.connect(reconnect_bootstrap["ws_url"] + "?token=" + reconnect_bootstrap["token"] + "&client_id=goal-reconnect") as reconnected:
                    await _recv_until(reconnected, "ready")
                    await reconnected.send(json.dumps({"type": "attach", "chat_id": chat_id}))
                    await _recv_until(reconnected, "attached")
                    state = await _recv_until(reconnected, "goal_state")
                    assert state["goal_state"] == {"active": False}
    finally:
        release_close.set()
        release_checkpoint.set()
        try:
            if process is not None:
                # Keep the model/barrier server live while its client exits.
                await _stop_inline_gateway(process, diagnostics=diagnostics)
        finally:
            await server.cleanup()


@pytest.mark.skipif(not (sys.platform.startswith("linux") and os.name == "posix"), reason="Linux signals only")
@pytest.mark.asyncio
async def test_inline_gateway_timeout_dumps_tasks_and_reaps(tmp_path: Path, capsys: pytest.CaptureFixture) -> None:
    (tmp_path / "gateway-stacks.log").write_text(
        'Thread secret\n  File "/private/path/gateway.py", line 42 in blocked\n    secret source\n'
    )
    log_path = tmp_path / "diagnostic.log"
    diagnostics = tmp_path / "tasks.log"
    script = _TASK_DIAGNOSTICS + """
async def blocked():
    secret_variable = 'must-not-appear-in-diagnostics'
    await asyncio.Event().wait()
async def main():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    asyncio.create_task(blocked(), name='private-task-name')
    print('ready', flush=True)
    await asyncio.Event().wait()
asyncio.run(main())
"""
    with log_path.open("wb") as log:
        process = subprocess.Popen([sys.executable, "-c", script], stdout=log, stderr=subprocess.STDOUT,
                                   env={**os.environ, "SMOKE_TASK_DIAGNOSTICS": str(diagnostics)})
    try:
        deadline = time.monotonic() + 5
        while "ready" not in log_path.read_text() and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert "ready" in log_path.read_text()
        with pytest.raises(subprocess.TimeoutExpired):
            await _stop_inline_gateway(process, diagnostics=diagnostics, timeout=0.1)
        assert process.returncode is not None
        captured = capsys.readouterr().out
        assert "('gateway.py', '42', 'blocked')" in captured
        assert "/private/path" not in captured
        assert "secret source" not in captured
        output = diagnostics.read_text()
        assert "Gateway async task locations end" in output
        assert "<string> blocked " in output
        assert "private-task-name" not in output
        assert "must-not-appear-in-diagnostics" not in output
    finally:
        if process.poll() is None:
            process.kill()
        process.wait(timeout=10)
