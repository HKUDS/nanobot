"""Reserve an explicit home's TCP endpoints without a probe/close/rebind window."""

from __future__ import annotations

import errno
import os
import socket
from collections.abc import Generator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass


@dataclass(frozen=True)
class ListenerSpec:
    host: str
    port: int
    pinned: bool = False


@dataclass(frozen=True)
class HomeEndpoints:
    health: socket.socket | None
    webui: socket.socket | None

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
    *, health: ListenerSpec | None, webui: ListenerSpec | None,
) -> Generator[HomeEndpoints]:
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
            if key not in bound:
                bound[key] = stack.enter_context(_bind(spec.host, 0))
        yield HomeEndpoints(bound.get("health"), bound.get("webui"))
