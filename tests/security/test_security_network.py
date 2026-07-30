from __future__ import annotations

import asyncio
import ipaddress
import socket
from unittest.mock import patch
from urllib.request import getproxies_environment

import httpx
import httpx2
import pytest

from nanobot.security.network import (
    Httpx2PinnedDNSAsyncTransport,
    PinnedDNSAsyncTransport,
    ProxyRoutes,
    configure_ssrf_whitelist,
    contains_internal_url,
    is_loopback_host,
    pin_resolved_url_dns,
    resolve_url_target,
    validate_url_target,
)

_PROXY_ENV_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")


@pytest.fixture(autouse=True)
def _clear_proxy_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (*_PROXY_ENV_VARS, "NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr("nanobot.security.network.getproxies", getproxies_environment)


def _fake_resolve(host: str, results: list[str]):
    def _resolver(hostname, port, family=0, type_=0):
        if hostname == host:
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 0)) for ip in results]
        raise socket.gaierror(f"cannot resolve {hostname}")
    return _resolver


def _fake_resolve_v6(host: str, results: list[str]):
    def _resolver(hostname, port, family=0, type_=0):
        if hostname == host:
            entries = []
            for ip in results:
                if ":" in ip:
                    entries.append((socket.AF_INET6, socket.SOCK_STREAM, 0, "", (ip, 0, 0, 0)))
                else:
                    entries.append((socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 0)))
            return entries
        raise socket.gaierror(f"cannot resolve {hostname}")
    return _resolver


def test_is_loopback_host_classification() -> None:
    for host in ("localhost", "LOCALHOST.", "127.0.0.1", "127.0.0.2", "::1", "[::1]"):
        assert is_loopback_host(host), f"Expected loopback: {host}"
    for host in ("0.0.0.0", "::", "192.168.1.10", "api.internal", "example.com"):
        assert not is_loopback_host(host), f"Expected non-loopback: {host}"


def test_validate_url_target_scheme_and_ip_policies() -> None:
    ok, err = validate_url_target("ftp://example.com/file")
    assert not ok
    assert "http" in err.lower()

    ok, _ = validate_url_target("http://")
    assert not ok

    private_ipv4_cases = [
        ("127.0.0.1", "loopback"),
        ("127.0.0.2", "loopback_alt"),
        ("10.0.0.1", "rfc1918_10"),
        ("172.16.5.1", "rfc1918_172"),
        ("192.168.1.1", "rfc1918_192"),
        ("169.254.169.254", "metadata"),
        ("0.0.0.0", "zero"),
    ]
    for ip, label in private_ipv4_cases:
        with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("evil.com", [ip])):
            ok, err = validate_url_target("http://evil.com/path")
            assert not ok, f"Should block {label} ({ip})"
            assert "private" in err.lower() or "blocked" in err.lower()

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_v6("evil.com", ["::1"])):
        ok, _ = validate_url_target("http://evil.com/")
        assert not ok

    for ipv6_mapped, check_msg in (
        ("::ffff:127.0.0.1", True),
        ("::ffff:169.254.169.254", False),
        ("::ffff:10.0.0.1", False),
    ):
        with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_v6("evil.com", [ipv6_mapped])):
            ok, err = validate_url_target("http://evil.com/")
            assert not ok, f"Should block {ipv6_mapped}"
            if check_msg:
                assert "blocked" in err.lower()

    special_ip_urls = (
        "http://[64:ff9b::169.254.169.254]/",
        "http://[64:ff9b:1::10.0.0.1]/",
        "http://[::ffff:0:127.0.0.1]/",
        "http://[2002:7f00:0001::]/",
        "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
        "http://[::127.0.0.1]/",
        "http://224.0.0.1/",
        "http://240.0.0.1/",
        "http://[ff02::1]/",
    )
    for url in special_ip_urls:
        ok, err, resolved_ips = resolve_url_target(url)
        assert not ok, f"Should block special/translated IP {url}, got ok=True ips={resolved_ips}"
        assert resolved_ips == ()

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_v6("example.com", ["2606:4700::6810:84e5"])):
        ok, err = validate_url_target("http://example.com/")
        assert ok, f"Should allow public IPv6, got: {err}"

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("example.com", ["93.184.216.34"])):
        ok, err = validate_url_target("http://example.com/page")
        assert ok, f"Should allow public IP, got: {err}"

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("github.com", ["140.82.121.3"])):
        ok, _ = validate_url_target("https://github.com/HKUDS/nanobot")
        assert ok


def test_blocks_sampled_addresses_from_internal_networks() -> None:
    configure_ssrf_whitelist([])
    blocked_networks = [
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "::/128",
        "::1/128",
        "fc00::/7",
        "fe80::/10",
    ]
    samples: list[str] = []
    for cidr in blocked_networks:
        network = ipaddress.ip_network(cidr)
        samples.append(str(network.network_address))
        if network.num_addresses > 2:
            samples.append(str(network.network_address + 1))
            samples.append(str(network[-2]))

    for idx, ip in enumerate(samples):
        host = f"internal-{idx}.example"
        resolver = _fake_resolve_v6 if ":" in ip else _fake_resolve
        with patch("nanobot.security.network.socket.getaddrinfo", resolver(host, [ip])):
            ok, err = validate_url_target(f"http://{host}/")
        assert not ok, f"expected {ip} to be blocked"
        assert "blocked" in err.lower() or "private" in err.lower()


def test_resolve_url_target_validation_and_proxy_delegation() -> None:
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("example.com", ["93.184.216.34"])):
        ok, err, resolved_ips = resolve_url_target("http://example.com/page")
    assert ok, err
    assert resolved_ips == ("93.184.216.34",)

    for label, character in (("nul", "\x00"), ("tab", "\t"), ("space", " "), ("del", "\x7f")):
        with patch("nanobot.security.network.socket.getaddrinfo") as getaddrinfo:
            ok, error, resolved_ips = resolve_url_target(f"https://mail{character}host.invalid/")
        assert not ok, label
        assert error.startswith(("Invalid URL:", "Invalid hostname:")), label
        assert resolved_ips == (), label
        getaddrinfo.assert_not_called()

    for trust_remote_dns, expected_ok in ((False, False), (True, True)):
        with patch(
            "nanobot.security.network.socket.getaddrinfo",
            side_effect=socket.gaierror("local DNS unavailable"),
        ):
            ok, err, resolved_ips = resolve_url_target(
                "https://proxy-only.example/image.png",
                trust_remote_dns=trust_remote_dns,
            )
        assert ok is expected_ok, err
        assert resolved_ips == ()

    local_urls = (
        "http://localhost/secret",
        "http://service.localhost/secret",
        "http://127.0.0.1/secret",
        "http://169.254.169.254/latest",
        "http://[::1]/secret",
        "http://0177.0.0.1/",
        "http://2130706433/",
        "http://127.1/",
        "http://0x7f000001/",
        "http://0/",
    )
    for url in local_urls:
        with patch(
            "nanobot.security.network.socket.getaddrinfo",
            side_effect=socket.gaierror("local DNS unavailable"),
        ):
            ok, _, _ = resolve_url_target(url, trust_remote_dns=True)
        assert not ok, url

    for empty_infos in (
        [],
        [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("not-an-ip", 0))],
    ):
        with patch("nanobot.security.network.socket.getaddrinfo", return_value=empty_infos):
            ok, err, resolved_ips = resolve_url_target("http://empty.example/")
        assert not ok, f"Should fail closed for empty/unparseable DNS results: {empty_infos}"
        assert err
        assert resolved_ips == ()


def test_pin_resolved_url_dns_prevents_rebind_and_preserves_other_hosts() -> None:
    def _rebinding_resolver(hostname, port, family=0, type_=0, proto=0, flags=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", 0))]

    for host in ("example.com", b"example.com", "EXAMPLE.COM.", b"EXAMPLE.COM."):
        with patch(
            "nanobot.security.network.socket.getaddrinfo", side_effect=_rebinding_resolver
        ) as resolver:
            with pin_resolved_url_dns("http://example.com/page", ("93.184.216.34",)):
                infos = socket.getaddrinfo(host, 80, socket.AF_UNSPEC, socket.SOCK_STREAM)
            assert socket.getaddrinfo is resolver
            resolver.assert_not_called()
        assert infos[0][4][0] == "93.184.216.34", host

    expected = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.35", 443))]
    for host in ("other.example", b"other.example"):
        with patch(
            "nanobot.security.network.socket.getaddrinfo", return_value=expected
        ) as resolver:
            with pin_resolved_url_dns("https://example.com/", ("93.184.216.34",)):
                infos = socket.getaddrinfo(
                    host, 443, socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, socket.AI_CANONNAME
                )
            assert socket.getaddrinfo is resolver
            resolver.assert_called_once_with(
                host, 443, socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, socket.AI_CANONNAME
            )
        assert infos == expected, host


def test_httpx_transports_share_global_dns_pin_lock():
    assert Httpx2PinnedDNSAsyncTransport._resolver_lock is PinnedDNSAsyncTransport._resolver_lock


@pytest.mark.asyncio
@pytest.mark.parametrize("client_module, transport", [
    (httpx, PinnedDNSAsyncTransport), (httpx2, Httpx2PinnedDNSAsyncTransport),
])
async def test_pinned_dns_httpx_does_not_connect_to_rebound_loopback(monkeypatch, client_module, transport):
    public_ip = "93.184.216.34"
    requests: list[bytes] = []
    lookups: list[str | bytes] = []
    connections: list[tuple[str, int]] = []

    async def serve(reader, writer):
        try:
            request = await reader.readuntil(b"\r\n\r\n")
            requests.append(request.split(b"\r\n", 1)[0])
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\n"
                b"Connection: close\r\n\r\ninternal secret"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    original_getaddrinfo = socket.getaddrinfo

    def rebinding_resolver(host, port, family=0, type_=0, proto=0, flags=0):
        if host in ("rebind.example", b"rebind.example"):
            lookups.append(host)
            ip = public_ip if len(lookups) == 1 else "127.0.0.1"
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, port or 0))]
        return original_getaddrinfo(host, port, family, type_, proto, flags)

    loop = asyncio.get_running_loop()
    original_create_connection = loop.create_connection

    async def controlled_connection(protocol_factory, host, port, **kwargs):
        connections.append((host, port))
        if host == public_ip:
            raise OSError("Test stopped the connection to the validated public IP")
        return await original_create_connection(protocol_factory, host, port, **kwargs)

    monkeypatch.setattr("nanobot.security.network._allowed_networks", [])
    monkeypatch.setattr(socket, "getaddrinfo", rebinding_resolver)
    monkeypatch.setattr(loop, "create_connection", controlled_connection)
    async with server, client_module.AsyncClient(
        transport=transport(), trust_env=False, timeout=3.0
    ) as client:
        response = None
        try:
            response = await client.get(f"http://rebind.example:{port}/secret")
        except client_module.ConnectError:
            pass

    assert socket.getaddrinfo is rebinding_resolver
    assert response is None, f"DNS pinning bypass: HTTP {response.status_code}: {response.text}"
    assert connections == [(public_ip, port)]
    assert requests == []
    assert lookups == ["rebind.example"]


def test_env_proxy_helpers_and_contains_internal_url(monkeypatch) -> None:
    with monkeypatch.context() as mp:
        mp.setenv("HTTPS_PROXY", "http://proxy.example:8080")
        mp.setenv("NO_PROXY", "localhost,127.0.0.1,::1,0.0.1")

        routes = ProxyRoutes()
        assert routes.proxy_for("https://example.com/page") == "http://proxy.example:8080"
        assert routes.proxy_for("https://example.com:invalid/page") is None
        assert routes.proxy_for("http://example.com/page") is None
        mp.setenv("ALL_PROXY", "fallback.example:8080")
        routes = ProxyRoutes()
        assert routes.proxy_for("http://example.com/page") == "http://fallback.example:8080"
        assert routes.proxy_for("https://example.com/page") == "http://proxy.example:8080"
        assert routes.proxy_for("http://localhost:8765/mcp") is None
        assert routes.proxy_for("http://[::1]:8765/mcp") is None
        assert routes.proxy_for("http://127.0.0.1/mcp") is None
        assert routes.proxy_for("http://11.0.0.1/mcp") == "http://fallback.example:8080"

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("169.254.169.254", ["169.254.169.254"])):
        assert contains_internal_url("curl -s http://169.254.169.254/computeMetadata/v1/")
        assert contains_internal_url("curl http://169.254.169.254/latest/meta-data/", allow_loopback=True)

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("localhost", ["127.0.0.1"])):
        assert contains_internal_url("wget http://localhost:8080/secret")
        assert not contains_internal_url("curl http://localhost:8765/", allow_loopback=True)

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("example.com", ["127.0.0.1"])):
        assert contains_internal_url("curl http://example.com:8765/", allow_loopback=True)

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_v6("evil.com", ["::ffff:127.0.0.1"])):
        assert contains_internal_url("curl http://evil.com/secret")

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("example.com", ["93.184.216.34"])):
        assert not contains_internal_url("curl https://example.com/api/data")

    assert not contains_internal_url("echo hello && ls -la")


def test_ssrf_whitelist_cgnat_behavior() -> None:
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
        ok, _ = validate_url_target("http://ts.local/api")
        assert not ok

    try:
        configure_ssrf_whitelist(["100.64.0.0/10"])
        with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
            ok, err = validate_url_target("http://ts.local/api")
            assert ok, f"Whitelisted CGNAT should be allowed, got: {err}"

        with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("evil.com", ["10.0.0.1"])):
            ok, _ = validate_url_target("http://evil.com/secret")
            assert not ok

        with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_v6("ts.local", ["::ffff:100.100.1.1"])):
            ok, err = validate_url_target("http://ts.local/api")
            assert ok, f"Whitelisted IPv6-mapped CGNAT should be allowed, got: {err}"

        configure_ssrf_whitelist(["not-a-cidr", "100.64.0.0/10"])
        with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
            ok, _ = validate_url_target("http://ts.local/api")
            assert ok
    finally:
        configure_ssrf_whitelist([])
