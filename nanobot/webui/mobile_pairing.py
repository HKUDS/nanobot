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
import json
import re
import secrets
import socket
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import quote, urlsplit

from aiohttp import web
from filelock import FileLock
from pydantic import BaseModel
from typing_extensions import NotRequired, TypedDict

from nanobot.utils.helpers import _write_text_atomic  # pyright: ignore[reportPrivateUsage]
from nanobot.webui.http_utils import (
    is_lan_ip,
    is_loopback_host,
    mobile_transport_allowed,
    read_bounded_json_body,
    safe_host_header,
)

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
    pair_id: NotRequired[str]
    name: str
    platform: str
    model: str
    created_at: int
    last_seen_at: int
    revoked_at: int | None


class PairingPhone(TypedDict):
    name: str
    platform: str
    model: str


class PendingPairSummary(TypedDict):
    phone: NotRequired[PairingPhone]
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


def mobile_origin(url: str) -> str:
    """Use a single explicit origin. Never fall back from TLS to a LAN address."""
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").rstrip(".")
        if (not host or not safe_host_header(parsed.netloc) or parsed.port == 0
                or is_loopback_host(host) or host.endswith(".localhost") or host in {"0.0.0.0", "::"}):
            return ""
        if parsed.scheme in {"https", "wss"}:
            return f"https://{parsed.netloc}"
        if parsed.scheme in {"http", "ws"} and is_lan_ip(host):
            return f"http://{parsed.netloc}"
    except ValueError:
        pass
    return ""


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


class _StoredPair(PendingPairSummary):
    token_hash: str
    approved: NotRequired[bool]


class _StoredDevice(MobileDeviceSummary):
    secret_hash: str


class _StoredState(BaseModel):
    version: Literal[1]
    pending_pairs: dict[str, _StoredPair]
    devices: dict[str, _StoredDevice]


class MobileDeviceStore:
    """Thread- and process-safe store for mobile pairing tickets and paired devices."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.path = directory / "mobile-devices.json"
        self._lock_path = directory / "mobile-devices.lock"
        self._thread_lock = threading.RLock()

    @contextmanager
    def _locked(self) -> Any:
        with self._thread_lock:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            with FileLock(str(self._lock_path), mode=0o600):
                yield

    def _read_unlocked(self) -> _StoredState:
        try:
            return _StoredState.model_validate_json(self.path.read_text(encoding="utf-8"), strict=True)
        except FileNotFoundError:
            return _StoredState(version=1, pending_pairs={}, devices={})
        except ValueError:
            # An empty snapshot would sign out every device and overwrite the file on the next write.
            raise OSError(f"Invalid mobile device store: {self.path}") from None

    def _write_unlocked(self, state: _StoredState) -> None:
        _write_text_atomic(self.path, state.model_dump_json(indent=2))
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
    def _device_summary(entry: _StoredDevice) -> MobileDeviceSummary:
        return {
            "device_id": entry["device_id"],
            "pair_id": entry.get("pair_id", ""),
            "name": entry["name"],
            "platform": entry["platform"],
            "model": entry["model"],
            "created_at": entry["created_at"],
            "last_seen_at": entry["last_seen_at"],
            "revoked_at": entry["revoked_at"],
        }

    @staticmethod
    def _pending_summary(entry: _StoredPair) -> PendingPairSummary:
        summary: PendingPairSummary = {
            "pair_id": entry["pair_id"],
            "label": entry["label"],
            "created_at": entry["created_at"],
            "expires_at": entry["expires_at"],
        }
        if "phone" in entry and not entry.get("approved"):
            summary["phone"] = entry["phone"]
        return summary

    def start_pair(
        self,
        *,
        public_ws_url: str,
        label: str = "",
        ttl_s: int = _DEFAULT_PAIR_TTL_S,
        replace_pair_id: str = "",
        gateway_id: str = "",
        gateway_name: str = "",
    ) -> PairingStartResult:
        clamped_ttl = max(_MIN_PAIR_TTL_S, min(_MAX_PAIR_TTL_S, int(ttl_s)))
        clean_label = _sanitize_label(label, default="Mobile device")
        host_name = _sanitize_label(gateway_name, default=socket.gethostname() or "nanobot")
        origin = mobile_origin(public_ws_url)
        if not origin:
            raise MobilePairingError("https_required", "Use HTTPS or a private LAN IP reachable from your phone.")
        urls = [origin]

        now = int(time.time())
        expires_at = now + clamped_ttl
        pair_id = str(uuid.uuid4())
        pair_token = secrets.token_urlsafe(32)

        with self._locked():
            state = self._read_unlocked()
            self._prune_expired(state, now)
            state.pending_pairs.pop(replace_pair_id, None)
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

    def request_pair(
        self, *, pair_token: str, device_name: str = "", platform: str = "android", model: str = "",
    ) -> str:
        """Reserve a code for one scan. No device or credential exists yet."""
        token_hash = _sha256_hex(pair_token.strip())
        platform = _normalize_platform(platform)
        model = _sanitize_label(model, default="")
        name = _sanitize_label(device_name, default=model or f"{platform.title()} device")
        with self._locked():
            state = self._read_unlocked()
            now = int(time.time())
            self._prune_expired(state, now)
            for pair in state.pending_pairs.values():
                if hmac.compare_digest(pair["token_hash"], token_hash):
                    pair["token_hash"] = ""
                    pair["phone"] = {"name": name, "platform": platform, "model": model}
                    pair["expires_at"] = min(pair["expires_at"], now + 45)
                    self._write_unlocked(state)
                    return pair["pair_id"]
        raise MobilePairingError("pair_invalid_or_expired", status=401)

    @staticmethod
    def _requested_pair(state: _StoredState, pair_id: str) -> tuple[_StoredPair, PairingPhone]:
        pair = state.pending_pairs.get(pair_id)
        if not pair or "phone" not in pair or pair["expires_at"] <= time.time():
            raise MobilePairingError("pair_invalid_or_expired", status=401)
        return pair, pair["phone"]

    def approve_pair(self, pair_id: str) -> None:
        with self._locked():
            state = self._read_unlocked()
            pair, _ = self._requested_pair(state, pair_id)
            pair["approved"] = True
            self._write_unlocked(state)

    def finish_pair(self, pair_id: str, *, gateway_id: str, gateway_name: str) -> PairingRedeemResult | None:
        with self._locked():
            state = self._read_unlocked()
            pair, phone = self._requested_pair(state, pair_id)
            if not pair.get("approved"):
                return None
            if sum(d["revoked_at"] is None for d in state.devices.values()) >= _MAX_DEVICES:
                raise MobilePairingError("device_limit_reached", status=409)
            del state.pending_pairs[pair_id]
            device_id = f"dev_{uuid.uuid4().hex[:16]}"
            device_secret = f"nbmd_{secrets.token_urlsafe(32)}"
            now = int(time.time())
            state.devices[device_id] = {
                **phone,
                "device_id": device_id,
                "pair_id": pair_id,
                "secret_hash": _sha256_hex(device_secret),
                "created_at": now,
                "last_seen_at": now,
                "revoked_at": None,
            }
            self._write_unlocked(state)
        return {
            **phone,
            "device_id": device_id,
            "device_secret": device_secret,
            "created_at": now,
            "gateway_id": gateway_id,
            "gateway_name": gateway_name,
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
            if entry is None:
                return "invalid"
            if entry["revoked_at"] is not None:
                return "revoked"
            if not hmac.compare_digest(entry["secret_hash"], secret_hash):
                return "invalid"
            if now - entry["last_seen_at"] >= _LAST_SEEN_PERSIST_INTERVAL_S:
                entry["last_seen_at"] = now
                self._write_unlocked(state)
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
            return removed

    def file_version(self) -> tuple[int, ...]:
        """Detect atomic replacements and in-place edits without opening the store."""
        try:
            stat = self.path.stat()
        except FileNotFoundError:
            return ()
        return stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size

    def removed_devices(self, device_ids: set[str]) -> set[str]:
        """Which of these were revoked or deleted, possibly by another process."""
        with self._locked():
            devices = self._read_unlocked().devices
        return {did for did in device_ids if did not in devices or devices[did].get("revoked_at") is not None}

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

    async def _wait_for_approval(self, request: web.BaseRequest, pair_id: str) -> PairingRedeemResult:
        # Keep the original redemption request open. Only that request receives the secret.
        try:
            while request.transport is not None and not request.transport.is_closing():
                result = await asyncio.to_thread(
                    self.store.finish_pair, pair_id, gateway_id=self.gateway_id, gateway_name=self.gateway_name,
                )
                if result is not None:
                    return result
                await asyncio.sleep(0.4)
            raise MobilePairingError("pair_cancelled", status=401)
        except BaseException:
            await asyncio.to_thread(self.store.cancel_pair, pair_id)
            raise

    async def handle(self, request: web.BaseRequest) -> web.StreamResponse:
        peer = request.remote or "unknown"
        if request.path != MOBILE_PAIR_REDEEM_PATH or request.method != "POST":
            response = web.json_response({"error": "not_found"}, status=404)
        elif not mobile_transport_allowed(peer, request.headers, tls=request.secure):
            response = web.json_response({"error": "https_required"}, status=403)
        elif self._is_rate_limited(peer):
            response = web.json_response({"error": "rate_limited"}, status=429)
        else:
            pair_id = ""
            try:
                raw_body = await read_bounded_json_body(request, _REDEEM_BODY_MAX_BYTES)
                payload_obj: Any = json.loads(raw_body.decode("utf-8"))
                if not isinstance(payload_obj, dict):
                    raise MobilePairingError("invalid_payload", "JSON object required")
                payload = cast(dict[str, Any], payload_obj)
                pair_id = await asyncio.to_thread(
                    self.store.request_pair,
                    pair_token=str(payload.get("pair_token", "")),
                    device_name=str(payload.get("device_name", "")),
                    platform=str(payload.get("platform", "android")),
                    model=str(payload.get("model", "")),
                )
                result = await self._wait_for_approval(request, pair_id)
                response = web.json_response(result, status=201)
            except web.HTTPException as exc:
                response = web.json_response({"error": exc.reason.lower().replace(" ", "_")}, status=exc.status)
            except (ValueError, UnicodeError):
                response = web.json_response({"error": "invalid_json"}, status=400)
            except MobilePairingError as exc:
                if exc.status == 401 and not pair_id:
                    self._record_failure(peer)
                response = web.json_response({"error": exc.code, "message": exc.message}, status=exc.status)
            except OSError:
                response = web.json_response({"error": "local_io_error"}, status=500)

        response.headers["Cache-Control"] = "no-store"
        response.force_close()
        return response
