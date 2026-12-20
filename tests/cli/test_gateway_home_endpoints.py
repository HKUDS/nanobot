"""Port selection and cleanup at the socket reservation boundary."""

import errno
import socket

import pytest

from nanobot.gateway.home_endpoints import ListenerSpec, reserve_home_endpoints

HOST = "127.0.0.1"


@pytest.fixture(params=["health", "webui"])
def port_conflict(request):
    """Exactly one preferred port is occupied for the duration of the test."""
    busy_role = request.param
    with socket.create_server((HOST, 0)) as busy:
        with socket.socket() as free:
            free.bind((HOST, 0))
            free_port = free.getsockname()[1]
        other = "webui" if busy_role == "health" else "health"
        yield {busy_role: busy.getsockname()[1], other: free_port}, busy_role


def test_only_conflicting_port_falls_back(port_conflict):
    ports, busy = port_conflict
    # Pinning the other listener must not disable fallback for this one.
    specs = {role: ListenerSpec(HOST, port, pinned=role != busy) for role, port in ports.items()}
    with reserve_home_endpoints(**specs) as endpoints:
        chosen = {role: getattr(endpoints, role).getsockname()[1] for role in specs}
        assert [role for role in ports if chosen[role] != ports[role]] == [busy]
        for port in chosen.values():
            with socket.socket() as competitor, pytest.raises(OSError):
                competitor.bind((HOST, port))


def test_pin_conflict_fails_and_releases_other_socket(port_conflict):
    ports, busy = port_conflict
    specs = {role: ListenerSpec(HOST, port, pinned=True) for role, port in ports.items()}
    with pytest.raises(OSError), reserve_home_endpoints(**specs):
        pytest.fail("must not move a pinned port")
    with socket.socket() as competitor:
        competitor.bind((HOST, ports["webui" if busy == "health" else "health"]))


def test_invalid_bind_is_not_treated_as_a_port_conflict():
    with pytest.raises(OSError) as exc, reserve_home_endpoints(
        health=ListenerSpec("192.0.2.17", 12345), webui=None,
    ):
        pytest.fail("must not hide a bad address")
    assert exc.value.errno in (errno.EADDRNOTAVAIL, 10049)
