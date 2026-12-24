"""Real native IPC -> isolated Python resolver -> compiled OpenTUI -> real gateway.

No model call, Desktop install, user config, global command or PATH modification.
"""
import codecs
import fcntl
import importlib.util
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

import pyte

source, host_binary = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
spec = importlib.util.spec_from_file_location("gateway_smoke", source / "tests/webui/test_gateway_webui_smoke.py")
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
app = Path(os.environ["NANOBOT_TEST_APP"]).resolve() if os.environ.get("NANOBOT_TEST_APP") else None
resources = app / "Contents/Resources/runtime" if app else None
nanobot_spec = importlib.util.find_spec("nanobot")
tui = (Path(nanobot_spec.origin).parent / "tui/bin/nanobot-tui-darwin-arm64"
       if resources else source / "tui/dist/nanobot-tui-darwin-arm64")
assert tui.is_file(), "Build the matching upstream TUI first (bun run build)"


def collect(fd, output, needle):
    screen = pyte.Screen(120, 32)
    stream = pyte.Stream(screen)
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    stream.feed(decoder.decode(bytes(output)))
    def reached():
        return needle in output or needle.decode() in "\n".join(screen.display)
    deadline = time.monotonic() + 20
    while not reached() and time.monotonic() < deadline:
        if select.select([fd], [], [], 0.1)[0]:
            try:
                chunk = os.read(fd, 65536)
                output.extend(chunk)
                stream.feed(decoder.decode(chunk))
            except OSError:
                break
    plain = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b" ", bytes(output))
    plain = re.sub(rb"\s+", b" ", plain)
    assert reached(), f"Terminal never reached {needle!r}; text={plain[-3000:]!r}"


def start_gateway(config, log):
    if resources is None:
        return smoke._start_gateway(config, log)
    with log.open("wb") as stream:
        return subprocess.Popen([str(resources / "venv/bin/nanobot"), "gateway", "--config", str(config)],
                                cwd=config.parent, stdout=stream, stderr=subprocess.STDOUT)


def own_terminal():
    # Model a real foreground terminal; a PTY alone misses SIGTTIN regressions.
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


with tempfile.TemporaryDirectory(prefix="nb-tui-", dir="/tmp") as temporary:
    root = Path(temporary)
    workspace = root / "data/workspace"
    workspace.mkdir(parents=True)
    config, log = root / "data/config.json", root / "gateway.log"
    ws_port, gateway_port = smoke._free_port(), smoke._free_port()
    smoke._write_smoke_config(config, workspace=workspace, ws_port=ws_port, gateway_port=gateway_port)
    gateway = start_gateway(config, log)
    native = None
    clients = []
    try:
        base = f"http://127.0.0.1:{ws_port}"
        bootstrap = smoke._wait_for_bootstrap(base, gateway, log)
        env = {key: value for key, value in os.environ.items() if not key.startswith("NANOBOT_TUI_")}
        env.update(NANOBOT_DESKTOP_ROOT=str(root), NANOBOT_DESKTOP_CLIENT_CACHE=str(root / "cache"),
                   NANOBOT_DESKTOP_RESOURCES_DIR=str(resources or root / "bundled"),
                   NANOBOT_TUI_BIN=str(tui), TERM="xterm-256color")
        native = subprocess.Popen([str(host_binary)], env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert select.select([native.stdout], [], [], 10)[0], "Native host failed to start"
        assert native.stdout.readline() == b"ready\n"
        descriptor = json.loads((root / "terminal/instance-v1.json").read_text())
        request = {"instanceId": descriptor["instanceId"], "gatewayId": bootstrap["terminal"]["gatewayId"]}
        resolver_command = [sys.executable, "-I", "-S", str(source / "nanobot/cli/desktop_tui.py"), "--resolve"]
        resolved = subprocess.run(resolver_command, input=json.dumps(request).encode() + b"\n",
                                  env=env, capture_output=True, timeout=10)
        assert resolved.returncode == 0 and not resolved.stderr, "Native/Python credential handoff failed"
        assert json.loads(resolved.stdout)["gatewayId"] == request["gatewayId"]
        assert smoke._BOOTSTRAP_SECRET.encode() not in resolved.stdout

        cli = [sys.executable, "-m", "nanobot"]
        attach = [sys.executable, "-c", "from nanobot.cli.desktop_tui import main; main()"]
        scenarios = [(attach, "attach")]
        if resources:
            # Only the external CLI installation owns the terminal binary.
            env.pop("NANOBOT_TUI_BIN", None)
            env.pop("PYTHONPATH", None)
            env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
            env["NANOBOT_TUI_NO_DOWNLOAD"] = "1"
            scenarios += [(cli, "picker"), (cli, "cancel")]
        if app:
            scenarios += [([str(app / "Contents/MacOS/NanobotDesktop"), "--terminal"], "external-guidance")]
        for command, scenario in scenarios:
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
            child = subprocess.Popen(command,
                                     cwd=root if resources else source, env=env, stdin=slave, stdout=slave, stderr=slave,
                                     preexec_fn=own_terminal)
            os.close(slave)
            output = bytearray()
            clients.append((child, master, output))
            if scenario == "external-guidance":
                collect(master, output, b"separately installed nanobot CLI")
                assert child.wait(timeout=10) == 4
                assert gateway.poll() is None
                continue
            if scenario in {"picker", "cancel"}:
                collect(master, output, b"Choose a target")
                if scenario == "cancel":
                    os.write(master, b"\x03")
                    collect(master, output, b"Target selection cancelled")
                    assert child.wait(timeout=10) == 130
                    assert gateway.poll() is None
                    continue
                os.write(master, b"\x1b[B\x1b[A\r")  # Down, up, confirm Desktop.
            collect(master, output, b"Ready")
            output.clear()
            os.write(master, b"/model\r")
            collect(master, output, b"Current model")
            assert b"custom/smoke-model" in output
        assert gateway.poll() is None
        for child, master, output in clients:
            if child.poll() in {4, 130}:
                continue
            # The UI's /exit path (not a gateway command) closes only this client.
            os.write(master, b"/exit\r")
            collect(master, output, b"backend remains running")
            deadline = time.monotonic() + 10
            while child.poll() is None and time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        break
            assert child.wait(timeout=10) == 0
            assert gateway.poll() is None
            assert smoke._get_bootstrap(f"{base}/webui/terminal") == bootstrap["terminal"]
            assert b"gateway stop" not in output
            assert smoke._BOOTSTRAP_SECRET.encode() not in output
        # A new gateway on the same port may never replace the selected instance.
        smoke._stop_gateway(gateway)
        gateway = start_gateway(config, log)
        replacement = smoke._wait_for_bootstrap(base, gateway, log)
        assert replacement["terminal"] != bootstrap["terminal"]
        rejected = subprocess.run(resolver_command, input=json.dumps(request).encode() + b"\n",
                                  env=env, capture_output=True, timeout=10)
        assert rejected.returncode == 3 and not rejected.stdout and not rejected.stderr
        if app:
            subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)], check=True)
        print("Native/Python/OpenTUI integration passed: external client, /model, client-only exit, same-port replacement rejected, no bootstrap secret in client output.")
        if app:
            print("Packaged checks passed: native launcher guidance and external CLI picker/cancel.")
    finally:
        for child, master, _ in clients:
            os.close(master)
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                os.killpg(child.pid, signal.SIGCONT)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
        if native is not None:
            native.stdin.close()
            try:
                native.wait(timeout=10)
            except subprocess.TimeoutExpired:
                native.kill()
                native.wait()
        smoke._stop_gateway(gateway)
