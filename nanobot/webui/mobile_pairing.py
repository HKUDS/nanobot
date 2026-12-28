"""QR pairing and per-device authentication for native mobile clients.

Pairing invitations are short-lived and single-use. Redeeming an invitation
registers an independent device identity backed by a per-device secret whose
SHA-256 digest is stored on disk; the gateway's static master secret is never
embedded in QR codes or handed to mobile devices.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, TypedDict, cast
from urllib.parse import quote, urlsplit

from aiohttp import web
from filelock import FileLock

from nanobot.utils.helpers import _write_text_atomic  # pyright: ignore[reportPrivateUsage]
from nanobot.webui.http_utils import is_loopback_host, read_bounded_json_body

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig

MOBILE_PAIR_REDEEM_PATH = "/api/mobile/pair/redeem"
MOBILE_DEVICES_PATH = "/api/mobile/devices"
PAIRING_CODE_PREFIX = "nbmp1."
PAIRING_URI_SCHEME = "nanobot://pair"
DEVICE_ID_HEADER = "X-Nanobot-Device-Id"
DEVICE_SECRET_HEADER = "X-Nanobot-Device-Secret"

_DEFAULT_PAIR_TTL_S = 300
_MIN_PAIR_TTL_S = 60
_MAX_PAIR_TTL_S = 900
_MAX_PENDING_PAIRS = 8
_MAX_DEVICES = 64
_REDEEM_BODY_MAX_BYTES = 4096
_LAST_SEEN_PERSIST_INTERVAL_S = 60
_ALLOWED_PLATFORMS = frozenset({"android", "ios", "macos", "windows", "linux", "other"})
_DEVICE_ID_RE = re.compile(r"^dev_[a-f0-9]{16,32}$")
_PAIR_ID_RE = re.compile(r"^[0-9a-f-]{36}$")

VerifyDeviceResult = Literal["ok", "revoked", "invalid"]


class MobilePairingError(Exception):
    """Domain error with stable machine-readable error code."""

    def __init__(self, code: str, message: str = "", *, status: int = 400) -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.status = status


class MobileDeviceSummary(TypedDict):
    device_id: str
    name: str
    platform: str
    model: str
    created_at: int
    last_seen_at: int
    revoked_at: int | None


class PendingPairSummary(TypedDict):
    pair_id: str
    label: str
    created_at: int
    expires_at: int


class PairingStartResult(TypedDict):
    pair_id: str
    label: str
    created_at: int
    expires_at: int
    urls: list[str]
    pairing_code: str
    pairing_uri: str
    listening_host: str
    listening_port: int
    lan_reachable: bool
    gateway_id: str
    gateway_name: str


class PairingRedeemResult(TypedDict):
    device_id: str
    device_secret: str
    name: str
    platform: str
    model: str
    created_at: int
    gateway_id: str
    gateway_name: str


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(value: str) -> bytes:
    padding = "=" * (-len(value) % 4)
    return base64.b64decode(value + padding, altchars=b"-_", validate=True)


def _sanitize_label(raw: object, *, default: str, max_len: int = 64) -> str:
    if not isinstance(raw, str):
        return default
    cleaned = " ".join(raw.split()).strip()
    if not cleaned:
        return default
    return cleaned[:max_len]


def _normalize_platform(raw: object) -> str:
    if not isinstance(raw, str):
        return "other"
    value = raw.strip().lower()
    return value if value in _ALLOWED_PLATFORMS else "other"


def _ip_priority(addr: ipaddress.IPv4Address) -> tuple[int, str]:
    text = str(addr)
    if text.startswith("192.168."):
        return (0, text)
    if text.startswith("10."):
        return (1, text)
    if addr.is_private:
        return (2, text)
    return (3, text)


def _usable_lan_ipv4(raw: str) -> ipaddress.IPv4Address | None:
    try:
        addr = ipaddress.IPv4Address(raw.strip())
    except ValueError:
        return None
    if addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return None
    return addr


def listen_on_lan(config: WebSocketConfig) -> dict[str, Any]:
    """Settings that let the LAN in. The gateway won't start there without a password, so make one if needed."""
    values = config.model_dump(by_alias=True, exclude_none=True)
    values.update(host="0.0.0.0", enabled=True)
    if not (config.token.strip() or config.token_issue_secret.strip() or config.trusted_proxy_auth):
        values["tokenIssueSecret"] = secrets.token_urlsafe(32)
    return type(config).model_validate(values).model_dump(by_alias=True, exclude_none=True)


def discover_lan_ipv4_addresses() -> list[str]:
    """Return local non-loopback IPv4 addresses sorted with LAN ranges first."""
    found: dict[str, ipaddress.IPv4Address] = {}

    def record(candidate: str) -> None:
        addr = _usable_lan_ipv4(candidate)
        if addr is not None:
            found[str(addr)] = addr

    # Probe preferred outbound interface without transmitting packets.
    for target in ("192.0.2.1", "10.255.255.254"):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect((target, 80))
            record(sock.getsockname()[0])
        except OSError:
            pass
        finally:
            sock.close()

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            if info[4]:
                record(str(info[4][0]))
    except OSError:
        pass

    if sys.platform.startswith("linux"):
        try:
            proc = subprocess.run(
                ["ip", "-4", "-o", "addr", "show", "scope", "global"],
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            if proc.returncode == 0:
                for line in proc.stdout.splitlines():
                    match = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)/", line)
                    if match:
                        record(match.group(1))
        except (OSError, subprocess.SubprocessError):
            pass

    return [str(addr) for addr in sorted(found.values(), key=_ip_priority)]


def build_candidate_urls(
    *,
    listening_host: str,
    port: int,
    scheme: str = "http",
    public_ws_url: str = "",
    override_hosts: list[str] | None = None,
) -> list[str]:
    """Build ordered candidate base URLs a mobile client can dial."""
    urls: list[str] = []

    def add_url(url: str) -> None:
        cleaned = url.rstrip("/")
        if cleaned and cleaned not in urls:
            urls.append(cleaned)

    if public_ws_url.strip():
        parsed = urlsplit(public_ws_url.strip())
        if parsed.scheme in {"ws", "wss", "http", "https"} and parsed.netloc:
            http_scheme = "https" if parsed.scheme in {"wss", "https"} else "http"
            add_url(f"{http_scheme}://{parsed.netloc}")

    if override_hosts:
        for raw_host in override_hosts:
            host = raw_host.strip()
            if not host:
                continue
            if "://" in host:
                parsed = urlsplit(host)
                if parsed.scheme in {"http", "https"} and parsed.netloc:
                    add_url(f"{parsed.scheme}://{parsed.netloc}")
            else:
                authority = f"[{host}]" if ":" in host and not host.startswith("[") else host
                add_url(f"{scheme}://{authority}:{port}")

    host = listening_host.strip()
    if host and host not in {"0.0.0.0", "::", "*"} and not is_loopback_host(host):
        authority = f"[{host}]" if ":" in host and not host.startswith("[") else host
        add_url(f"{scheme}://{authority}:{port}")
    elif not (urls and is_loopback_host(host)):
        # A loopback gateway behind a proxy answers only at the proxy's address.
        for ip in discover_lan_ipv4_addresses():
            add_url(f"{scheme}://{ip}:{port}")

    return urls


def encode_pairing_code(
    *,
    urls: list[str],
    pair_token: str,
    gateway_name: str,
    gateway_id: str,
    expires_at: int,
) -> tuple[str, str]:
    """Encode pairing payload into a compact copyable code and deep-link URI."""
    payload = {
        "v": 1,
        "u": urls,
        "t": pair_token,
        "n": gateway_name,
        "g": gateway_id,
        "e": expires_at,
    }
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    code = f"{PAIRING_CODE_PREFIX}{_b64url_encode(raw)}"
    uri = f"{PAIRING_URI_SCHEME}?code={quote(code, safe='.')}"
    return code, uri


def decode_pairing_code(value: str) -> dict[str, Any]:
    """Decode either a raw ``nbmp1.`` code or ``nanobot://pair?code=...`` URI."""
    text = value.strip()
    if text.startswith(PAIRING_URI_SCHEME):
        parsed = urlsplit(text)
        for pair in parsed.query.split("&"):
            key, sep, val = pair.partition("=")
            if sep and key == "code":
                text = val
                break
    text = "".join(text.split())
    if not text.startswith(PAIRING_CODE_PREFIX) or len(text) > 8192:
        raise MobilePairingError("pair_code_invalid", "Invalid mobile pairing code")
    try:
        decoded_obj: Any = json.loads(_b64url_decode(text[len(PAIRING_CODE_PREFIX):]))
    except (ValueError, UnicodeError):
        raise MobilePairingError("pair_code_invalid", "Malformed mobile pairing code") from None
    if not isinstance(decoded_obj, dict):
        raise MobilePairingError("pair_code_invalid", "Unsupported mobile pairing code version")
    decoded = cast(dict[str, Any], decoded_obj)
    if decoded.get("v") != 1:
        raise MobilePairingError("pair_code_invalid", "Unsupported mobile pairing code version")
    return decoded


def render_terminal_qr(data: str) -> str:
    """Render a compact Unicode half-block QR code for terminal output."""
    import qrcode
    from qrcode.constants import ERROR_CORRECT_L

    qr = qrcode.QRCode(border=2, error_correction=ERROR_CORRECT_L)
    qr.add_data(data)
    qr.make(fit=True)
    matrix: list[list[bool]] = qr.get_matrix()
    lines: list[str] = []
    # Invert modules so dark-mode terminals display a crisp scannable light-on-dark QR.
    for row_idx in range(0, len(matrix), 2):
        top = matrix[row_idx]
        bottom = matrix[row_idx + 1] if row_idx + 1 < len(matrix) else [False] * len(top)
        chars: list[str] = []
        for t_dark, b_dark in zip(top, bottom, strict=True):
            # True = dark module; render light background with dark modules using block glyphs.
            t_light = not t_dark
            b_light = not b_dark
            if t_light and b_light:
                chars.append("█")
            elif t_light and not b_light:
                chars.append("▀")
            elif not t_light and b_light:
                chars.append("▄")
            else:
                chars.append(" ")
        lines.append("".join(chars))
    return "\n".join(lines)


@dataclass
class _StoredState:
    pending_pairs: dict[str, dict[str, Any]]
    devices: dict[str, dict[str, Any]]


class MobileDeviceStore:
    """Thread- and process-safe store for mobile pairing tickets and paired devices."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.path = directory / "mobile-devices.json"
        self._lock_path = directory / "mobile-devices.lock"
        self._thread_lock = threading.RLock()
        self._last_seen_written: dict[str, int] = {}

    @contextmanager
    def _locked(self) -> Any:
        with self._thread_lock:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            with FileLock(str(self._lock_path), mode=0o600):
                yield

    def _read_unlocked(self) -> _StoredState:
        # Any other read error must not pass for an empty store: the next write would erase every device.
        try:
            raw_obj: Any = json.loads(self.path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return _StoredState(pending_pairs={}, devices={})
        if not isinstance(raw_obj, dict):
            return _StoredState(pending_pairs={}, devices={})
        raw = cast(dict[str, Any], raw_obj)
        pending_obj: Any = raw.get("pending_pairs")
        devices_obj: Any = raw.get("devices")
        pending_map: dict[str, dict[str, Any]] = {}
        if isinstance(pending_obj, dict):
            for k, v in cast(dict[Any, Any], pending_obj).items():
                if isinstance(k, str) and isinstance(v, dict):
                    pending_map[k] = cast(dict[str, Any], v)
        devices_map: dict[str, dict[str, Any]] = {}
        if isinstance(devices_obj, dict):
            for k, v in cast(dict[Any, Any], devices_obj).items():
                if isinstance(k, str) and isinstance(v, dict):
                    devices_map[k] = cast(dict[str, Any], v)
        return _StoredState(pending_pairs=pending_map, devices=devices_map)

    def _write_unlocked(self, state: _StoredState) -> None:
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "pending_pairs": state.pending_pairs,
            "devices": state.devices,
        }
        _write_text_atomic(self.path, json.dumps(payload, indent=2, ensure_ascii=False))
        try:
            self.path.chmod(0o600)
        except OSError:
            pass

    @staticmethod
    def _prune_expired(state: _StoredState, now: int) -> bool:
        expired = [
            pid
            for pid, entry in state.pending_pairs.items()
            if int(entry.get("expires_at", 0)) <= now
        ]
        for pid in expired:
            state.pending_pairs.pop(pid, None)
        return bool(expired)

    @staticmethod
    def _device_summary(entry: dict[str, Any]) -> MobileDeviceSummary:
        revoked = entry.get("revoked_at")
        return {
            "device_id": str(entry.get("device_id", "")),
            "name": str(entry.get("name", "")),
            "platform": str(entry.get("platform", "other")),
            "model": str(entry.get("model", "")),
            "created_at": int(entry.get("created_at", 0)),
            "last_seen_at": int(entry.get("last_seen_at", 0)),
            "revoked_at": int(revoked) if isinstance(revoked, int) else None,
        }

    @staticmethod
    def _pending_summary(entry: dict[str, Any]) -> PendingPairSummary:
        return {
            "pair_id": str(entry.get("pair_id", "")),
            "label": str(entry.get("label", "")),
            "created_at": int(entry.get("created_at", 0)),
            "expires_at": int(entry.get("expires_at", 0)),
        }

    def start_pair(
        self,
        *,
        label: str = "",
        ttl_s: int = _DEFAULT_PAIR_TTL_S,
        listening_host: str = "127.0.0.1",
        port: int = 8765,
        scheme: str = "http",
        public_ws_url: str = "",
        override_hosts: list[str] | None = None,
        gateway_id: str = "",
        gateway_name: str = "",
    ) -> PairingStartResult:
        clamped_ttl = max(_MIN_PAIR_TTL_S, min(_MAX_PAIR_TTL_S, int(ttl_s)))
        clean_label = _sanitize_label(label, default="Mobile device")
        host_name = _sanitize_label(gateway_name, default=socket.gethostname() or "nanobot")
        urls = build_candidate_urls(
            listening_host=listening_host,
            port=port,
            scheme=scheme,
            public_ws_url=public_ws_url,
            override_hosts=override_hosts,
        )
        lan_reachable = not is_loopback_host(listening_host) or bool(public_ws_url.strip())

        now = int(time.time())
        expires_at = now + clamped_ttl
        pair_id = str(uuid.uuid4())
        pair_token = secrets.token_urlsafe(32)

        with self._locked():
            state = self._read_unlocked()
            self._prune_expired(state, now)
            if len(state.pending_pairs) >= _MAX_PENDING_PAIRS:
                oldest = sorted(
                    state.pending_pairs.items(),
                    key=lambda item: int(item[1].get("created_at", 0)),
                )
                for old_id, _ in oldest[: len(state.pending_pairs) - _MAX_PENDING_PAIRS + 1]:
                    state.pending_pairs.pop(old_id, None)
            state.pending_pairs[pair_id] = {
                "pair_id": pair_id,
                "token_hash": _sha256_hex(pair_token),
                "label": clean_label,
                "created_at": now,
                "expires_at": expires_at,
            }
            self._write_unlocked(state)

        code, uri = encode_pairing_code(
            urls=urls,
            pair_token=pair_token,
            gateway_name=host_name,
            gateway_id=gateway_id,
            expires_at=expires_at,
        )
        return {
            "pair_id": pair_id,
            "label": clean_label,
            "created_at": now,
            "expires_at": expires_at,
            "urls": urls,
            "pairing_code": code,
            "pairing_uri": uri,
            "listening_host": listening_host,
            "listening_port": port,
            "lan_reachable": lan_reachable,
            "gateway_id": gateway_id,
            "gateway_name": host_name,
        }

    def cancel_pair(self, pair_id: str) -> bool:
        target = pair_id.strip()
        if not _PAIR_ID_RE.fullmatch(target):
            raise MobilePairingError("pair_id_invalid", "Invalid pairing id")
        with self._locked():
            state = self._read_unlocked()
            removed = state.pending_pairs.pop(target, None) is not None
            if removed:
                self._write_unlocked(state)
            return removed

    def redeem_pair(
        self,
        *,
        pair_token: str,
        device_name: str = "",
        platform: str = "android",
        model: str = "",
        gateway_id: str = "",
        gateway_name: str = "",
    ) -> PairingRedeemResult:
        token = pair_token.strip()
        if len(token) < 16 or len(token) > 256:
            raise MobilePairingError("pair_invalid_or_expired", "Invalid or expired pairing code", status=401)
        token_hash = _sha256_hex(token)
        clean_platform = _normalize_platform(platform)
        clean_model = _sanitize_label(model, default="", max_len=64)
        fallback_name = clean_model or f"{clean_platform.title()} device"
        clean_name = _sanitize_label(device_name, default=fallback_name, max_len=64)
        host_name = _sanitize_label(gateway_name, default=socket.gethostname() or "nanobot")
        now = int(time.time())

        with self._locked():
            state = self._read_unlocked()
            pruned = self._prune_expired(state, now)

            matched_pair_id: str | None = None
            for pid, entry in state.pending_pairs.items():
                stored_hash = entry.get("token_hash")
                if isinstance(stored_hash, str) and hmac.compare_digest(stored_hash, token_hash):
                    matched_pair_id = pid
                    break

            if matched_pair_id is None:
                if pruned:
                    self._write_unlocked(state)
                raise MobilePairingError(
                    "pair_invalid_or_expired",
                    "Pairing code is invalid, already used, or expired",
                    status=401,
                )

            active_devices = sum(
                1 for d in state.devices.values() if d.get("revoked_at") is None
            )
            if active_devices >= _MAX_DEVICES:
                raise MobilePairingError(
                    "device_limit_reached",
                    f"Maximum paired mobile devices ({_MAX_DEVICES}) reached",
                    status=409,
                )

            # Single-use: consume the pending pair before issuing credentials.
            state.pending_pairs.pop(matched_pair_id, None)
            device_id = f"dev_{uuid.uuid4().hex[:16]}"
            device_secret = f"nbmd_{secrets.token_urlsafe(32)}"
            state.devices[device_id] = {
                "device_id": device_id,
                "name": clean_name,
                "platform": clean_platform,
                "model": clean_model,
                "secret_hash": _sha256_hex(device_secret),
                "created_at": now,
                "last_seen_at": now,
                "revoked_at": None,
            }
            self._write_unlocked(state)
            self._last_seen_written[device_id] = now

        return {
            "device_id": device_id,
            "device_secret": device_secret,
            "name": clean_name,
            "platform": clean_platform,
            "model": clean_model,
            "created_at": now,
            "gateway_id": gateway_id,
            "gateway_name": host_name,
        }

    def verify_device(self, device_id: str, device_secret: str) -> VerifyDeviceResult:
        did = device_id.strip()
        secret = device_secret.strip()
        if not _DEVICE_ID_RE.fullmatch(did) or len(secret) < 16 or len(secret) > 256:
            return "invalid"
        secret_hash = _sha256_hex(secret)
        now = int(time.time())

        with self._locked():
            state = self._read_unlocked()
            entry = state.devices.get(did)
            if not isinstance(entry, dict):
                return "invalid"
            if entry.get("revoked_at") is not None:
                return "revoked"
            stored_hash = entry.get("secret_hash")
            if not isinstance(stored_hash, str) or not hmac.compare_digest(stored_hash, secret_hash):
                return "invalid"
            last_written = self._last_seen_written.get(did, int(entry.get("last_seen_at", 0)))
            if now - last_written >= _LAST_SEEN_PERSIST_INTERVAL_S:
                entry["last_seen_at"] = now
                self._write_unlocked(state)
                self._last_seen_written[did] = now
            return "ok"

    def revoke_device(self, device_id: str) -> MobileDeviceSummary:
        did = device_id.strip()
        if not _DEVICE_ID_RE.fullmatch(did):
            raise MobilePairingError("device_id_invalid", "Invalid device id")
        now = int(time.time())
        with self._locked():
            state = self._read_unlocked()
            entry = state.devices.get(did)
            if not isinstance(entry, dict):
                raise MobilePairingError("device_not_found", "Mobile device not found", status=404)
            if entry.get("revoked_at") is None:
                entry["revoked_at"] = now
                self._write_unlocked(state)
            return self._device_summary(entry)

    def delete_device(self, device_id: str) -> bool:
        did = device_id.strip()
        if not _DEVICE_ID_RE.fullmatch(did):
            raise MobilePairingError("device_id_invalid", "Invalid device id")
        with self._locked():
            state = self._read_unlocked()
            removed = state.devices.pop(did, None) is not None
            if removed:
                self._write_unlocked(state)
                self._last_seen_written.pop(did, None)
            return removed

    def removed_devices(self, device_ids: set[str]) -> set[str]:
        """Which of these were revoked or deleted, possibly by another process."""
        with self._locked():
            devices = self._read_unlocked().devices
        return {did for did in device_ids if did not in devices or devices[did].get("revoked_at") is not None}

    def rename_device(self, device_id: str, name: str) -> MobileDeviceSummary:
        did = device_id.strip()
        if not _DEVICE_ID_RE.fullmatch(did):
            raise MobilePairingError("device_id_invalid", "Invalid device id")
        clean_name = _sanitize_label(name, default="", max_len=64)
        if not clean_name:
            raise MobilePairingError("device_name_invalid", "Device name cannot be empty")
        with self._locked():
            state = self._read_unlocked()
            entry = state.devices.get(did)
            if not isinstance(entry, dict):
                raise MobilePairingError("device_not_found", "Mobile device not found", status=404)
            entry["name"] = clean_name
            self._write_unlocked(state)
            return self._device_summary(entry)

    def snapshot(self) -> tuple[list[MobileDeviceSummary], list[PendingPairSummary]]:
        now = int(time.time())
        with self._locked():
            state = self._read_unlocked()
            if self._prune_expired(state, now):
                self._write_unlocked(state)
            devices = sorted(
                (self._device_summary(entry) for entry in state.devices.values()),
                key=lambda item: (item["revoked_at"] is not None, -item["last_seen_at"], -item["created_at"]),
            )
            pending = sorted(
                (self._pending_summary(entry) for entry in state.pending_pairs.values()),
                key=lambda item: -item["created_at"],
            )
            return devices, pending


class MobilePairingHTTP:
    """Body-capable HTTP handler for ``POST /api/mobile/pair/redeem``."""

    _RATE_LIMIT_WINDOW_S = 300.0
    _RATE_LIMIT_MAX_FAILURES = 20

    def __init__(
        self,
        store: MobileDeviceStore,
        *,
        gateway_id: str,
        gateway_name: str = "",
    ) -> None:
        self.store = store
        self.gateway_id = gateway_id
        self.gateway_name = gateway_name or socket.gethostname() or "nanobot"
        self._failures: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def _is_rate_limited(self, peer: str) -> bool:
        now = time.monotonic()
        with self._lock:
            bucket = self._failures.get(peer)
            if not bucket:
                return False
            cutoff = now - self._RATE_LIMIT_WINDOW_S
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if not bucket:
                self._failures.pop(peer, None)
                return False
            return len(bucket) >= self._RATE_LIMIT_MAX_FAILURES

    def _record_failure(self, peer: str) -> None:
        now = time.monotonic()
        with self._lock:
            bucket = self._failures.setdefault(peer, deque())
            cutoff = now - self._RATE_LIMIT_WINDOW_S
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            bucket.append(now)

    async def handle(self, request: web.BaseRequest) -> web.StreamResponse:
        peer = request.remote or "unknown"
        if request.path != MOBILE_PAIR_REDEEM_PATH or request.method != "POST":
            response = web.json_response({"error": "not_found"}, status=404)
        elif self._is_rate_limited(peer):
            response = web.json_response({"error": "rate_limited"}, status=429)
        else:
            try:
                raw_body = await read_bounded_json_body(request, _REDEEM_BODY_MAX_BYTES)
                payload_obj: Any = json.loads(raw_body.decode("utf-8"))
                if not isinstance(payload_obj, dict):
                    raise MobilePairingError("invalid_payload", "JSON object required")
                payload = cast(dict[str, Any], payload_obj)
                result = await asyncio.to_thread(
                    self.store.redeem_pair,
                    pair_token=str(payload.get("pair_token", "")),
                    device_name=str(payload.get("device_name", "")),
                    platform=str(payload.get("platform", "android")),
                    model=str(payload.get("model", "")),
                    gateway_id=self.gateway_id,
                    gateway_name=self.gateway_name,
                )
                response = web.json_response(result, status=201)
            except web.HTTPException as exc:
                response = web.json_response({"error": exc.reason.lower().replace(" ", "_")}, status=exc.status)
            except (ValueError, UnicodeError):
                response = web.json_response({"error": "invalid_json"}, status=400)
            except MobilePairingError as exc:
                if exc.status == 401:
                    self._record_failure(peer)
                response = web.json_response({"error": exc.code, "message": exc.message}, status=exc.status)
            except OSError:
                response = web.json_response({"error": "local_io_error"}, status=500)

        response.headers["Cache-Control"] = "no-store"
        response.force_close()
        return response
