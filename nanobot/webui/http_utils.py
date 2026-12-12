from __future__ import annotations

import asyncio
import email.utils
import gzip
import hmac
import http
import ipaddress
import json
import re
import time
from dataclasses import dataclass
from typing import Any, cast
from urllib.parse import parse_qs, urlparse

from aiohttp import web
from websockets.datastructures import Headers
from websockets.http11 import Response

QueryParams = dict[str, list[str]]

_JSON_GZIP_MIN_BYTES = 4 * 1024
_JSON_GZIP_LEVEL = 2


@dataclass(slots=True)
class JSONResponseMetrics:
    """Serialization timings and sizes for an HTTP JSON response."""

    json_encode_ms: float = 0.0
    gzip_ms: float = 0.0
    response_bytes: int = 0
    gzip_enabled: bool = False


async def read_bounded_json_body(request: web.BaseRequest, max_bytes: int) -> bytes:
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    size = request.content_length
    if (size is None or not 0 < size <= max_bytes or request.headers.get("Content-Encoding")
            or request.headers.get("Transfer-Encoding") or request.headers.get("Expect")):
        raise web.HTTPBadRequest(text="Invalid JSON request framing")
    async with asyncio.timeout(4):
        return await request.content.readexactly(size)


def strip_trailing_slash(path: str) -> str:
    if len(path) > 1 and path.endswith("/"):
        return path.rstrip("/")
    return path or "/"


def normalize_config_path(path: str) -> str:
    return strip_trailing_slash(path)


def case_insensitive_header(headers: Any, key: str) -> str:
    """Read a header from websockets/http test stubs without assuming casing."""
    try:
        value = headers.get(key)
    except Exception:
        value = None
    if value is None:
        try:
            value = headers.get(key.lower())
        except Exception:
            value = None
    return str(value or "").strip()


def header_values(headers: Any, key: str) -> list[str]:
    """Return all raw values for a case-insensitive header name."""
    if headers is None:
        return []
    get_all = getattr(headers, "get_all", None)
    if callable(get_all):
        return [str(value) for value in (cast(Any, get_all(key)) or ())]
    getall = getattr(headers, "getall", None)
    if callable(getall):
        try:
            return [str(value) for value in cast(Any, getall(key))]
        except KeyError:
            return []
    items = getattr(headers, "items", None)
    if callable(items):
        lower = key.lower()
        return [
            str(value)
            for name, value in cast(Any, items())
            if str(name).lower() == lower and value is not None
        ]
    value = headers.get(key)
    if value is None:
        value = headers.get(key.lower())
    return [] if value is None else [str(value)]


def combined_list_header(headers: Any, key: str) -> str:
    """Combine repeated values for a comma-separated HTTP list header."""
    try:
        values = header_values(headers, key)
    except Exception:
        return case_insensitive_header(headers, key)
    return ", ".join(value.strip() for value in values if value.strip())


def safe_host_header(value: str) -> str:
    """Return a safe Host header value, or empty when it should not be echoed."""
    value = value.strip()
    if not value:
        return ""
    if re.fullmatch(r"\[[0-9A-Fa-f:.]+\](?::\d{1,5})?", value):
        return value
    if re.fullmatch(r"[A-Za-z0-9.-]+(?::\d{1,5})?", value):
        return value
    return ""


def etag_matches(value: str, etag: str) -> bool:
    target = etag.strip().removeprefix("W/")
    return any(
        candidate.strip().removeprefix("W/") in {"*", target}
        for candidate in value.split(",")
    )


def accepts_gzip(value: str) -> bool:
    wildcard_quality: float | None = None
    for item in value.split(","):
        name, *params = (part.strip() for part in item.split(";"))
        quality = 1.0
        for param in params:
            key, separator, raw_value = param.partition("=")
            if separator and key.strip().lower() == "q":
                try:
                    quality = float(raw_value.strip())
                except ValueError:
                    quality = 0.0
                break
        if name.lower() == "gzip":
            return quality > 0
        if name == "*":
            wildcard_quality = quality
    return wildcard_quality is not None and wildcard_quality > 0


def http_json_response(
    data: dict[str, Any],
    *,
    status: int = 200,
    accept_encoding: str | None = None,
    extra_headers: list[tuple[str, str]] | None = None,
    metrics: JSONResponseMetrics | None = None,
) -> Response:
    encode_started = time.perf_counter()
    body = json.dumps(data, ensure_ascii=False).encode("utf-8")
    if metrics is not None:
        metrics.json_encode_ms = (time.perf_counter() - encode_started) * 1000
    headers = [
        ("Date", email.utils.formatdate(usegmt=True)),
        ("Connection", "close"),
        ("Content-Type", "application/json; charset=utf-8"),
    ]
    if accept_encoding is not None:
        headers.append(("Vary", "Accept-Encoding"))
        if len(body) >= _JSON_GZIP_MIN_BYTES and accepts_gzip(accept_encoding):
            gzip_started = time.perf_counter()
            body = gzip.compress(body, compresslevel=_JSON_GZIP_LEVEL, mtime=0)
            if metrics is not None:
                metrics.gzip_ms = (time.perf_counter() - gzip_started) * 1000
                metrics.gzip_enabled = True
            headers.append(("Content-Encoding", "gzip"))
    if extra_headers:
        headers.extend(extra_headers)
    headers.append(("Content-Length", str(len(body))))
    if metrics is not None:
        metrics.response_bytes = len(body)
    reason = http.HTTPStatus(status).phrase
    return Response(status, reason, Headers(headers), body)


def http_response(
    body: bytes,
    *,
    status: int = 200,
    content_type: str = "text/plain; charset=utf-8",
    extra_headers: list[tuple[str, str]] | None = None,
) -> Response:
    headers = [
        ("Date", email.utils.formatdate(usegmt=True)),
        ("Connection", "close"),
        ("Content-Length", str(len(body))),
        ("Content-Type", content_type),
    ]
    if extra_headers:
        headers.extend(extra_headers)
    reason = http.HTTPStatus(status).phrase
    return Response(status, reason, Headers(headers), body)


def http_error(status: int, message: str | None = None) -> Response:
    body = (message or http.HTTPStatus(status).phrase).encode("utf-8")
    return http_response(body, status=status)


def parse_request_path(path_with_query: str) -> tuple[str, QueryParams]:
    """Parse normalized path and query parameters in one pass."""
    parsed = urlparse("ws://x" + path_with_query)
    path = strip_trailing_slash(parsed.path or "/")
    return path, parse_qs(parsed.query, keep_blank_values=True)


def parse_query(path_with_query: str) -> QueryParams:
    return parse_request_path(path_with_query)[1]


def query_first(query: QueryParams, key: str) -> str | None:
    values = query.get(key)
    return values[0] if values else None


def is_localhost(connection: Any) -> bool:
    addr = getattr(connection, "remote_address", None)
    if not addr:
        return False
    host = cast(Any, addr[0] if isinstance(addr, tuple) else addr)
    if not isinstance(host, str):
        return False
    if host.startswith("::ffff:"):
        host = host[7:]
    return host in {"127.0.0.1", "::1", "localhost"}


def _peer_ip(addr: Any) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    host = cast(Any, addr[0] if isinstance(addr, tuple) else addr)
    if not isinstance(host, str):
        return None
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def _address_matches_network(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
    network: ipaddress.IPv4Network | ipaddress.IPv6Network,
) -> bool:
    if isinstance(address, ipaddress.IPv4Address):
        if isinstance(network, ipaddress.IPv4Network):
            return address in network
        return ipaddress.IPv6Address(f"::ffff:{address}") in network
    if isinstance(network, ipaddress.IPv6Network):
        return address in network
    mapped = address.ipv4_mapped
    return mapped is not None and mapped in network


def is_trusted_proxy_authenticated_request(
    connection: Any,
    headers: Any,
    config: Any,
) -> bool:
    """Return True when a configured proxy peer presents a non-empty assertion."""
    return trusted_proxy_peer(getattr(connection, "remote_address", None), headers, config)


def trusted_proxy_peer(peer: Any, headers: Any, config: Any) -> bool:
    trusted_proxy_auth = getattr(config, "trusted_proxy_auth", None)
    if trusted_proxy_auth is None:
        return False
    address = _peer_ip(peer)
    if address is None:
        return False
    networks = getattr(trusted_proxy_auth, "_trusted_peer_networks", ())
    if not any(_address_matches_network(address, network) for network in networks):
        return False
    assertion_header = getattr(trusted_proxy_auth, "assertion_header", "")
    return bool(case_insensitive_header(headers, assertion_header))


def _host_without_port(value: str) -> str:
    value = value.strip().strip('"').strip("'")
    if not value:
        return ""
    if value.startswith("["):
        end = value.find("]")
        return value[1:end] if end > 0 else value
    if value.count(":") == 1:
        host, port = value.rsplit(":", 1)
        if port.isdigit():
            return host
    return value


def is_loopback_host(value: str) -> bool:
    host = _host_without_port(value)
    if host.startswith("::ffff:"):
        host = host[7:]
    host = host.rstrip(".").lower()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _split_comma_header(value: str) -> list[str]:
    return [part.strip() for part in value.split(",") if part.strip()]


def _forwarded_header_values(value: str, key: str) -> list[str]:
    values: list[str] = []
    for entry in _split_comma_header(value):
        for part in entry.split(";"):
            name, sep, raw = part.partition("=")
            if sep and name.strip().lower() == key:
                cleaned = raw.strip().strip('"')
                if cleaned:
                    values.append(cleaned)
    return values


def all_forwarded_values_are_loopback(headers: Any) -> bool:
    checks: list[str] = []
    try:
        for key in ("X-Forwarded-For", "X-Real-IP", "X-Forwarded-Host"):
            raw_values = header_values(headers, key)
            if not raw_values:
                continue
            parts = _split_comma_header(", ".join(raw_values))
            if not parts:
                return False
            checks.extend(parts)

        forwarded_values = header_values(headers, "Forwarded")
        if forwarded_values:
            entries = _split_comma_header(", ".join(forwarded_values))
            if not entries:
                return False
            for entry in entries:
                tokens = (
                    _forwarded_header_values(entry, "for")
                    + _forwarded_header_values(entry, "host")
                )
                if not tokens:
                    return False
                checks.extend(tokens)
    except Exception:
        return False
    return all(is_loopback_host(value) for value in checks)


def is_local_browser_request(connection: Any, headers: Any) -> bool:
    """Return True only for a local TCP peer presenting a local browser origin."""
    if not is_localhost(connection):
        return False
    try:
        hosts = header_values(headers, "Host")
    except Exception:
        return False
    if len(hosts) != 1 or not is_loopback_host(hosts[0]):
        return False
    return all_forwarded_values_are_loopback(headers)


def bearer_token(headers: Any) -> str | None:
    auth = headers.get("Authorization") or headers.get("authorization")
    if auth and auth.lower().startswith("bearer "):
        return auth[7:].strip() or None
    return None


def issue_route_secret_matches(headers: Any, configured_secret: str) -> bool:
    if not configured_secret:
        return True
    authorization = headers.get("Authorization") or headers.get("authorization")
    if authorization and authorization.lower().startswith("bearer "):
        supplied = authorization[7:].strip()
        return hmac.compare_digest(supplied, configured_secret)
    header_token = headers.get("X-Nanobot-Auth") or headers.get("x-nanobot-auth")
    if not header_token:
        return False
    return hmac.compare_digest(header_token.strip(), configured_secret)
