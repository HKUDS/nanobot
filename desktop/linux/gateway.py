"""Own a single profile through the public nanobot CLI, never by port alone."""

import errno
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import tempfile
import time
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

HOST = "127.0.0.1"


def document_snapshot(file: Path) -> tuple[Path, int, int, int] | None:
    # A replacement or modification at the same path needs a fresh confirmation.
    if file.is_absolute() and file.resolve(strict=True) == file:
        info = file.lstat()
        if stat.S_ISREG(info.st_mode):
            return file, info.st_dev, info.st_ino, info.st_ctime_ns


def browser_link(uri: str) -> bool:
    try:
        link = urlsplit(uri)
        if link.scheme not in ("http", "https") or not link.hostname or link.username is not None:
            return False
    except ValueError:
        return False
    decoded = unquote(uri).lower()
    return "bootstrapsecret=" not in decoded and "nativehosttoken=" not in decoded


def same_origin(uri: str, port: int) -> bool:
    return uri.startswith(f"http://{HOST}:{port}/")


def status_field(status, *prefixes):
    lines = (line.strip() for line in status.lower().splitlines())
    matches = [line for line in lines if line.startswith(prefixes)]
    if len(matches) > 1:
        raise RuntimeError("Ambiguous desktop gateway status.")
    return matches[0] if matches else ""


def running(status):
    state = status_field(status, "running:")
    if state not in ("running: yes", "running: no"):
        raise RuntimeError("Could not confirm the desktop gateway state.")
    return state == "running: yes"


def gateway_pid(status, health, web):
    pid = re.fullmatch("pid: ([1-9][0-9]*)", status_field(status, "pid:"))
    port = status_field(status, "port:", "health endpoint")
    page = status_field(status, "webui endpoint")
    if (running(status) and pid
            and (port == f"port: {health}" or port.startswith(f"health endpoint ({health}):"))
            and (not page or page.startswith(f"webui endpoint ({web}):"))):
        return pid[1]
    raise RuntimeError("Could not identify the gateway for this profile.")


def require_profile(path):
    if path.is_symlink():
        raise ValueError("Expected a separate desktop profile directory.")


def require_config(path):
    require_profile(path.parent)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Expected a regular, unshared desktop config file.")


def read_config(path):
    require_config(path)
    return json.loads(path.read_bytes())


def endpoints(data):
    gateway, web = data["gateway"], data["channels"]["websocket"]
    ports = gateway["port"], web["port"]
    secret = web.get("tokenIssueSecret") or web.get("token")
    if (gateway["host"] != HOST or web["host"] != HOST or web.get("unixSocketPath")
            or any(type(p) is not int or not 0 < p < 65536 for p in ports) or ports[0] == ports[1]
            or web.get("enabled") is not True or web.get("websocketRequiresToken") is not True
            or not isinstance(secret, str) or not secret.strip()):
        raise ValueError("Expected two distinct, authenticated loopback endpoints in config.json.")
    return *ports, secret.strip()


def owns_ports(pid, ports):
    # /proc/net/tcp is namespace-wide. Only count LISTEN sockets held by the CLI's PID.
    sockets = set()
    for fd in Path(f"/proc/{pid}/fd").iterdir():
        try:
            sockets.add(os.readlink(fd))
        except FileNotFoundError:
            continue  # A short-lived descriptor closed during enumeration.
    required = {f"0100007F:{port:04X}" for port in ports}  # 127.0.0.1 in /proc byte order
    with Path("/proc/net/tcp").open() as table:
        for line in table:
            row = line.split(None, 10)
            if len(row) > 9 and row[3] == "0A" and row[1] in required and f"socket:[{row[9]}]" in sockets:
                required.remove(row[1])
                if not required:
                    return True
    return False


def ready(port, path):
    conn = HTTPConnection(HOST, port, timeout=1)
    try:
        conn.request("GET", path)
        return conn.getresponse().status == 200
    except (OSError, HTTPException):
        return False
    finally:
        conn.close()


def require_available(port, config):
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind((HOST, port))
        except OSError as exc:
            if exc.errno != errno.EADDRINUSE:
                raise
            raise RuntimeError(f"Port {port} is already in use. Close the other instance "
                               f"or change the desktop port in {config}.") from exc


@dataclass(frozen=True, repr=False, eq=False)
class Session:
    """One verified handoff. A restart creates a new session even with identical settings."""

    pid: str
    health: int
    web: int
    secret: str

    @property
    def url(self):
        return f"http://{HOST}:{self.web}/#/?bootstrapSecret=" + quote(self.secret, safe="")

    def matches_config(self, config):
        try:
            return endpoints(read_config(config)) == (self.health, self.web, self.secret)
        except (OSError, ValueError, KeyError, TypeError):
            return False

    def current(self, config):
        try:
            return self.matches_config(config) and owns_ports(self.pid, {self.health, self.web})
        except OSError:
            return False


class Gateway:
    def __init__(self, profile: Path, beta: bool):
        require_profile(profile)
        profile.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.profile = profile
        self.config = profile / "config.json"
        self.defaults = (18792, 8767) if beta else (18790, 8765)
        self.runtime = self.session = None

    def run(self, runtime, *args, config=None):
        config = config or self.config
        if args[0] == "gateway":
            require_config(config)
        binary = runtime / "venv/bin"
        env = {k: v for k, v in os.environ.items()
               if not k.upper().startswith(("NANOBOT_", "PYTHON", "UV_", "PIP_"))
               and k.upper() not in {"_NANOBOT_COMPLETE", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "VIRTUAL_ENV"}}
        env.update(PATH=f"{binary}:{env.get('PATH', os.defpath)}", VIRTUAL_ENV=str(binary.parent),
                   PYTHONNOUSERSITE="1", PYTHONDONTWRITEBYTECODE="1", NO_COLOR="1", COLUMNS="160")
        if args[0] == "gateway" and "--background" in args:
            env["NANOBOT_DESKTOP_DOCUMENTS"] = "1"
        return subprocess.run(
            [binary / "nanobot", "--home", self.profile, *args, "--config", config],
            cwd=self.profile, env=env, check=True, capture_output=True, text=True, timeout=60,
        ).stdout

    def onboard(self, runtime):
        require_profile(self.profile)
        with tempfile.TemporaryDirectory(dir=self.profile) as tmp:
            path = Path(tmp) / "config.json"
            self.run(runtime, "onboard", "--workspace", self.profile / "workspace", config=path)
            data = read_config(path)
            health, web = self.defaults
            data["gateway"].update(host=HOST, port=health)
            data["channels"]["websocket"].update(
                host=HOST, port=web, enabled=True, websocketRequiresToken=True,
                tokenIssueSecret=secrets.token_urlsafe(32),
            )
            endpoints(data)
            with tempfile.NamedTemporaryFile(dir=tmp, delete=False) as prepared:
                prepared.write((json.dumps(data, indent=2) + "\n").encode())
            self.config.hardlink_to(prepared.name)  # Never replace a profile created concurrently.

    def start(self, runtime):
        self.session = None
        if not os.path.lexists(self.config):
            self.onboard(runtime)
        connection = endpoints(read_config(self.config))
        health, web, _ = connection
        status = self.run(runtime, "gateway", "status")
        if not running(status):
            for port in (health, web):
                require_available(port, self.config)
            if endpoints(read_config(self.config)) != connection:
                raise RuntimeError("Gateway settings changed before startup.")
            self.run(runtime, "gateway", "--port", str(health), "--background")
            self.runtime = runtime
            status = self.run(runtime, "gateway", "status")
        session = Session(gateway_pid(status, health, web), *connection)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if owns_ports(session.pid, {health, web}) and ready(health, "/health") and ready(web, "/"):
                if not session.current(self.config):
                    raise RuntimeError("The gateway changed during startup.")
                self.runtime, self.session = runtime, session
                return
            time.sleep(0.2)
        raise RuntimeError("The desktop gateway or WebUI did not become ready.")

    def document(self, ticket, session):
        if (not session or session is not self.session or not re.fullmatch(r"[a-zA-Z0-9_=-]{1,8192}", ticket)
                or not session.matches_config(self.config)):
            return None
        conn = HTTPConnection(HOST, session.web, timeout=3)
        try:
            # Recheck after connecting, before sending credentials on this socket.
            conn.connect()
            if not session.current(self.config) or session is not self.session:
                return None
            conn.request("GET", "/api/webui/local-document", headers={
                "X-Nanobot-Auth": session.secret, "X-Nanobot-Document": ticket,
            })
            response = conn.getresponse()
            if response.status != 200:
                return None
            body = response.read(8193)
            if len(body) > 8192 or response.length:  # Unread Content-Length means a truncated reply.
                return None
            return document_snapshot(Path(json.loads(body)["path"]))
        finally:
            conn.close()

    def stop(self, recovery=None):
        self.session = None
        if self.runtime or recovery:
            if running(self.run(recovery or self.runtime, "gateway", "stop")):
                raise RuntimeError("The desktop gateway is still running.")
            self.runtime = None
