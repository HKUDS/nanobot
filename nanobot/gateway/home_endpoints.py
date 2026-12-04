"""Reserve an explicit home's TCP endpoints without a probe/close/rebind window."""

from __future__ import annotations

import errno
import json
import os
import socket
from collections.abc import Generator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from nanobot.utils.atomic_file import atomic_write_text


@dataclass(frozen=True)
class ListenerSpec:
    host: str
    port: int
    pinned: bool = False


@dataclass(frozen=True)
class HomeEndpoints:
    health: socket.socket | None
    webui: socket.socket | None

    def remember_ports(self, path: Path) -> None:
        """Hints only: a future child must still bind before trusting either port."""
        ports = {name: sock.getsockname()[1] for name, sock in (
            ("health", self.health), ("webui", self.webui),
        ) if sock is not None}
        try:
            atomic_write_text(path, json.dumps(ports))
        except OSError:
            pass  # A read-only or unavailable hint must not prevent serving.


def _bind(host: str, port: int) -> socket.socket:
    # Use a single concrete address throughout, including published metadata.
    # Never send the browser back through hostname resolution after the bind.
    if not 0 <= port <= 65535:
        raise OSError(errno.EINVAL, f"Invalid TCP port: {port}")
    family, kind, proto, _, addr = socket.getaddrinfo(
        host or None, port, type=socket.SOCK_STREAM, flags=socket.AI_PASSIVE,
    )[0]
    sock = socket.socket(family, kind, proto)
    try:
        if os.name == "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if family == socket.AF_INET6:
            sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        sock.bind(addr)
        sock.listen(socket.SOMAXCONN)
        sock.setblocking(False)
        return sock
    except BaseException:
        sock.close()
        raise


def _port_conflict(exc: OSError) -> bool:
    # Winsock may report WSAEACCES for a port already bound exclusively.
    return exc.errno == errno.EADDRINUSE or getattr(exc, "winerror", None) in {10048, 10013}


@contextmanager
def reserve_home_endpoints(
    hints_path: Path, *, health: ListenerSpec | None, webui: ListenerSpec | None,
) -> Generator[HomeEndpoints]:
    hints: dict[str, object] = {}
    try:
        with hints_path.open(encoding="utf-8") as file:
            raw: object = json.loads(file.read(1024))
        if isinstance(raw, dict):
            hints = cast(dict[str, object], raw)
    except (OSError, ValueError):
        pass
    specs = {key: spec for key, spec in (("health", health), ("webui", webui)) if spec is not None}
    bound: dict[str, socket.socket] = {}
    with ExitStack() as stack:
        # Allocate explicit pins first, then both preferred ports before either
        # fallback. An ephemeral allocation mustn't steal the other preference.
        for key, spec in sorted(specs.items(), key=lambda item: not item[1].pinned):
            if not spec.port:
                continue
            try:
                bound[key] = stack.enter_context(_bind(spec.host, spec.port))
            except OSError as exc:
                if spec.pinned or not _port_conflict(exc):
                    raise
        for key, spec in specs.items():
            if key in bound:
                continue
            previous = hints.get(key)
            if spec.port and type(previous) is int and 0 < previous < 65536 and previous != spec.port:
                try:
                    bound[key] = stack.enter_context(_bind(spec.host, previous))
                    continue
                except OSError:
                    pass  # The hint, unlike the configured port, is entirely optional.
            bound[key] = stack.enter_context(_bind(spec.host, 0))
        yield HomeEndpoints(bound.get("health"), bound.get("webui"))
