from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
from contextlib import AsyncExitStack, contextmanager, suppress
from typing import Any, cast
from urllib.parse import urlparse, urlsplit
from urllib.request import getproxies

import httpx

_BLOCKED_NETWORKS = [
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),    # carrier-grade NAT
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),   # link-local / cloud metadata
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("224.0.0.0/4"),      # multicast v4
    ipaddress.ip_network("240.0.0.0/4"),      # reserved v4 (includes 255.255.255.255)
    ipaddress.ip_network("::/96"),            # unspecified, loopback ::1, deprecated IPv4-compatible
    ipaddress.ip_network("::ffff:0:0:0/96"),  # SIIT IPv4-translated (RFC 2765)
    ipaddress.ip_network("64:ff9b::/96"),     # NAT64 well-known prefix (RFC 6052)
    ipaddress.ip_network("64:ff9b:1::/48"),   # NAT64 local-use prefix (RFC 8215)
    ipaddress.ip_network("2001::/32"),        # Teredo (RFC 4380)
    ipaddress.ip_network("2002::/16"),        # 6to4 (RFC 3056)
    ipaddress.ip_network("fc00::/7"),         # unique local
    ipaddress.ip_network("fe80::/10"),        # link-local v6
    ipaddress.ip_network("fec0::/10"),        # deprecated site-local v6
    ipaddress.ip_network("ff00::/8"),         # multicast v6
]

_URL_RE = re.compile(r"https?://[^\s\"'`;|<>]+", re.IGNORECASE)
_URL_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_NUMERIC_IP_LABEL_RE = re.compile(r"^(?:0x[0-9a-f]+|[0-9]+)$")
_allowed_networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []


def is_loopback_host(host: str) -> bool:
    """Return whether a bind target is explicitly limited to loopback."""
    normalized = host.strip().rstrip(".").lower()
    if normalized == "localhost":
        return True
    if normalized.startswith("[") and normalized.endswith("]"):
        normalized = normalized[1:-1]
    with suppress(ValueError):
        return ipaddress.ip_address(normalized).is_loopback
    return False


def configure_ssrf_whitelist(cidrs: list[str]) -> None:
    """Allow specific CIDR ranges to bypass SSRF blocking (e.g. Tailscale's 100.64.0.0/10)."""
    global _allowed_networks
    nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for cidr in cidrs:
        with suppress(ValueError):
            nets.append(ipaddress.ip_network(cidr, strict=False))
    _allowed_networks = nets


def _normalize_addr(
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """Normalize IPv6-mapped IPv4 addresses to their IPv4 form.

    ``::ffff:127.0.0.1`` is semantically identical to ``127.0.0.1`` but
    Python's ipaddress treats it as an IPv6Address that matches neither
    ``127.0.0.0/8`` nor ``::1/128``.  Converting it to IPv4 ensures
    blocklist/allowlist checks work correctly.
    """
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped
    return addr


def _is_private(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    normalized = _normalize_addr(addr)
    if _allowed_networks and any(normalized in net for net in _allowed_networks):
        return False
    if normalized.is_multicast or normalized.is_reserved:
        return True
    return any(normalized in net for net in _BLOCKED_NETWORKS)


def _is_non_canonical_ip_literal(hostname: str) -> bool:
    """Return True for non-canonical IP literals rejected by ipaddress.ip_address()."""
    if not hostname or ":" in hostname:
        return True
    try:
        socket.inet_aton(hostname)
        return True
    except OSError:
        pass
    labels = hostname.split(".")
    if any(not label for label in labels):
        return True
    return all(_NUMERIC_IP_LABEL_RE.fullmatch(label) is not None for label in labels) or labels[-1].isdigit()


def resolve_url_target(
    url: str,
    *,
    allow_loopback: bool = False,
    trust_remote_dns: bool = False,
) -> tuple[bool, str, tuple[str, ...]]:
    """Validate a URL is safe to fetch: scheme, hostname, and resolved IPs.

    ``allow_loopback`` is intentionally narrow: it only permits literal
    loopback hosts (localhost, 127.0.0.0/8, ::1) when every resolved address is
    loopback. It does not allow RFC1918, link-local, metadata, or public DNS
    names that happen to resolve to loopback.

    ``trust_remote_dns`` accepts ordinary hostnames unavailable to local DNS.
    This is only safe when a user-configured trusted proxy owns final DNS
    resolution and network egress. Localhost names and private/internal IP
    literals remain blocked.

    Returns (ok, error_message, resolved_ips).  When ok is True,
    resolved_ips contains the public IPs that were validated for this URL, or
    is empty when an unresolved hostname is delegated to a trusted proxy.
    """
    # urlparse silently strips some control characters.
    if _URL_CONTROL_RE.search(url):
        return False, "Invalid URL: control characters are not allowed", ()

    try:
        p = urlparse(url)
    except Exception as e:
        return False, str(e), ()

    if p.scheme not in ("http", "https"):
        return False, f"Only http/https allowed, got '{p.scheme or 'none'}'", ()
    if not p.netloc:
        return False, "Missing domain", ()

    hostname = p.hostname
    if not hostname:
        return False, "Missing hostname", ()
    if any(char.isspace() for char in hostname):
        return False, "Invalid hostname: whitespace is not allowed", ()

    try:
        infos = socket.getaddrinfo(hostname, None, socket.AF_UNSPEC, socket.SOCK_STREAM)
    except socket.gaierror:
        if not trust_remote_dns:
            return False, f"Cannot resolve hostname: {hostname}", ()

        normalized_hostname = hostname.rstrip(".").lower()
        if normalized_hostname == "localhost" or normalized_hostname.endswith(".localhost"):
            return False, f"Blocked local/internal hostname: {hostname}", ()

        try:
            literal_addr = ipaddress.ip_address(normalized_hostname)
        except ValueError:
            if _is_non_canonical_ip_literal(normalized_hostname):
                return False, f"Blocked non-canonical IP address literal: {hostname}", ()
            return True, "", ()
        if _is_private(literal_addr):
            return False, f"Blocked private/internal address: {literal_addr}", ()
        return True, "", (str(_normalize_addr(literal_addr)),)

    addrs: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    for info in infos:
        try:
            addr = ipaddress.ip_address(info[4][0])
        except (ValueError, IndexError, TypeError):
            continue
        addrs.append(addr)
    if not addrs:
        return False, f"Cannot resolve hostname: {hostname}", ()
    if allow_loopback and _is_allowed_loopback_target(hostname, addrs):
        return True, "", tuple(dict.fromkeys(str(_normalize_addr(addr)) for addr in addrs))
    for addr in addrs:
        if _is_private(addr):
            return False, f"Blocked: {hostname} resolves to private/internal address {addr}", ()

    return True, "", tuple(dict.fromkeys(str(_normalize_addr(addr)) for addr in addrs))


def validate_url_target(url: str, *, allow_loopback: bool = False, trust_remote_dns: bool = False) -> tuple[bool, str]:
    """Validate a URL is safe to fetch: scheme, hostname, and resolved IPs."""
    ok, error, _ = resolve_url_target(url, allow_loopback=allow_loopback, trust_remote_dns=trust_remote_dns)
    return ok, error


def _matches_no_proxy(url: httpx.URL, entry: str) -> bool:
    # HTTPX strips default ports, including explicit :80 and :443.
    port = url.port if url.port is not None else (443 if url.scheme == "https" else 80)
    host = url.host.rstrip(".")
    if entry == "*" or entry == host:
        return True
    try:
        rule = urlsplit(entry if "://" in entry else f"//{entry}")
        if rule.scheme not in ("", "all", url.scheme) or rule.port not in (None, port):
            return False
    except ValueError:
        return False
    if not rule.hostname or rule.path not in ("", "/"):
        return False
    domain = rule.hostname.strip(".")
    if domain.startswith("*."):
        return host.endswith(domain[1:])
    if host == domain:
        return True
    if rule.scheme or not host.endswith(f".{domain}"):
        return False
    # Domain suffixes must not match part of an IP literal.
    with suppress(ValueError):
        ipaddress.ip_address(host)
        return False
    return True


class ProxyRoutes:
    """One snapshot for URL validation, connection probes and each HTTP request."""

    def __init__(self, shared_proxy: str | None = None) -> None:
        env = getproxies()
        self.exclusions = tuple(item.strip().lower() for item in env.get("no", "").split(",") if item.strip())
        self._proxies: dict[str, str] = {}
        if "*" in self.exclusions:
            return
        for scheme in ("http", "https"):
            proxy = shared_proxy or env.get(scheme) or env.get("all")
            if proxy:
                self._proxies[scheme] = proxy if "://" in proxy else f"http://{proxy}"

    def proxy_for(self, url: str | httpx.URL) -> str | None:
        try:
            target = httpx.URL(url) if isinstance(url, str) else url
        except httpx.InvalidURL:
            return None
        proxy = self._proxies.get(target.scheme)
        if not proxy or not target.host or any(_matches_no_proxy(target, rule) for rule in self.exclusions):
            return None
        return proxy

    def transport(self, direct: httpx.AsyncBaseTransport | None = None, **options: Any) -> httpx.AsyncBaseTransport:
        if direct is None:
            direct = httpx.AsyncHTTPTransport(**options)
        if not self._proxies:
            return direct
        proxies = {
            url: httpx.AsyncHTTPTransport(proxy=httpx.Proxy(url), **options)
            for url in set(self._proxies.values())
        }
        return _RoutedTransport(self, direct, proxies)


class _RoutedTransport(httpx.AsyncBaseTransport):
    """Route each hop without letting HTTPX re-interpret NO_PROXY or retry directly."""

    def __init__(
        self, routes: ProxyRoutes, direct: httpx.AsyncBaseTransport, proxies: dict[str, httpx.AsyncHTTPTransport],
    ) -> None:
        self._routes = routes
        self._direct = direct
        self._proxies = proxies

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        proxy = self._routes.proxy_for(request.url)
        transport = self._proxies[proxy] if proxy else self._direct
        return await transport.handle_async_request(request)

    async def aclose(self) -> None:
        async with AsyncExitStack() as stack:
            stack.push_async_callback(self._direct.aclose)
            for transport in self._proxies.values():
                stack.push_async_callback(transport.aclose)


@contextmanager
def pin_resolved_url_dns(url: str, resolved_ips: tuple[str, ...]):
    """Pin DNS lookups for the URL hostname to previously validated IPs.

    This temporarily overrides process-global resolver state. Do not use it
    directly across awaits unless the caller serializes access; prefer
    PinnedDNSAsyncTransport for HTTP requests.
    """
    try:
        hostname = urlparse(url).hostname
    except Exception:
        hostname = None
    if not hostname or not resolved_ips:
        yield
        return

    pinned_host = hostname.rstrip(".").lower()
    original_getaddrinfo = socket.getaddrinfo

    def _getaddrinfo(
        host: Any,
        port: Any,
        family: int = 0,
        type: int = 0,
        proto: int = 0,
        flags: int = 0,
    ) -> list[Any]:
        normalized_host = host.decode("ascii") if isinstance(host, bytes) else str(host)
        if normalized_host.rstrip(".").lower() != pinned_host:
            return original_getaddrinfo(host, port, family, type, proto, flags)
        infos: list[Any] = []
        for ip in resolved_ips:
            addr = ipaddress.ip_address(ip)
            addr_family = socket.AF_INET6 if addr.version == 6 else socket.AF_INET
            if family not in (0, socket.AF_UNSPEC, addr_family):
                continue
            sockaddr = (ip, port or 0, 0, 0) if addr_family == socket.AF_INET6 else (ip, port or 0)
            infos.append((addr_family, type or socket.SOCK_STREAM, proto, "", sockaddr))
        return infos

    socket.getaddrinfo = cast(Any, _getaddrinfo)
    try:
        yield
    finally:
        socket.getaddrinfo = original_getaddrinfo


class UnsafeURLRequestError(httpx.RequestError):
    """Raised when an outgoing request is rejected by URL safety validation."""


def _is_public_unicast(ip: str) -> bool:
    addr = _normalize_addr(ipaddress.ip_address(ip))
    if isinstance(addr, ipaddress.IPv6Address):
        # Only native global unicast, not translated/tunneled IPv4 targets.
        if addr.packed[0] >> 5 != 1 or addr.sixtofour or addr.teredo:
            return False
    return addr.is_global and not addr.is_multicast and not addr.is_reserved


async def _require_public_ips(request: httpx.Request) -> tuple[str, ...]:
    ok, error, ips = await asyncio.to_thread(resolve_url_target, str(request.url))
    if not ok:
        raise UnsafeURLRequestError(error, request=request)
    # A tool whitelist is not authorization for public-only callers. Reject
    # mixed answers and require a local DNS answer even for proxied requests.
    if not ips or not all(_is_public_unicast(ip) for ip in ips):
        raise UnsafeURLRequestError("Public addresses required", request=request)
    return ips


class PublicProxyTransport(httpx.AsyncHTTPTransport):
    """Public targets via an explicit trusted proxy (which owns final DNS/egress)."""

    def __init__(self, proxy: str) -> None:
        try:
            super().__init__(proxy=httpx.Proxy(proxy), trust_env=False)
        except ImportError as exc:
            raise ValueError("Configured proxy transport is unavailable") from exc

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await _require_public_ips(request)
        # Keep the original authority for HTTP forwarding, CONNECT, SOCKS,
        # Host and TLS certificate verification. Local pinning cannot constrain
        # a proxy's resolver; it must enforce public-only egress on its side.
        return await super().handle_async_request(request)


class PinnedDNSAsyncTransport(httpx.AsyncBaseTransport):
    """HTTPX transport that pins each request to the IPs validated for its URL."""

    _resolver_lock = asyncio.Lock()

    def __init__(
        self,
        *,
        allow_loopback: bool = False,
        inner: httpx.AsyncBaseTransport | None = None,
        public_only: bool = False,
    ) -> None:
        self._public_only = public_only
        self._allow_loopback = allow_loopback
        self._inner = inner or httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if self._public_only:
            resolved_ips = await _require_public_ips(request)
        else:
            ok, error, resolved_ips = await asyncio.to_thread(resolve_url_target, url, allow_loopback=self._allow_loopback)
            if not ok:
                raise UnsafeURLRequestError(error, request=request)
        async with self._resolver_lock:
            with pin_resolved_url_dns(url, resolved_ips):
                return await self._inner.handle_async_request(request)

    async def aclose(self) -> None:
        await self._inner.aclose()


def contains_internal_url(command: str, *, allow_loopback: bool = False) -> bool:
    """Return True if the command string contains a URL targeting an internal/private address."""
    for m in _URL_RE.finditer(command):
        url = m.group(0)
        ok, _ = validate_url_target(url, allow_loopback=allow_loopback)
        if not ok:
            return True
    return False


def _is_allowed_loopback_target(
    hostname: str,
    addrs: list[ipaddress.IPv4Address | ipaddress.IPv6Address],
) -> bool:
    if not addrs or not all(_normalize_addr(addr).is_loopback for addr in addrs):
        return False
    normalized = hostname.rstrip(".").lower()
    if normalized == "localhost":
        return True
    with suppress(ValueError):
        return ipaddress.ip_address(hostname).is_loopback
    return False
