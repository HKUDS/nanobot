from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import mimetypes
import os
import re
import shutil
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.config.paths import get_media_dir
from nanobot.security.workspace_access import WorkspaceScope
from nanobot.utils.helpers import safe_filename
from nanobot.utils.image_dimensions import read_image_dimensions, record_image_dimensions
from nanobot.webui.file_preview import WebUIFilePreviewError, resolve_file_path
from nanobot.webui.http_utils import (
    case_insensitive_header as _case_insensitive_header,
)
from nanobot.webui.http_utils import (
    http_error as _http_error,
)
from nanobot.webui.http_utils import (
    http_response as _http_response,
)

MediaDirProvider = Callable[[str | None], Path]
SignedMediaPath = Callable[[Path, str], dict[str, str] | None]


def b64url_encode(data: bytes) -> str:
    """URL-safe base64 without padding."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(value: str) -> bytes:
    """Reverse of :func:`b64url_encode`; caller handles decode errors."""
    pad = "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(value + pad)


def _default_media_dir(channel: str | None = None) -> Path:
    return get_media_dir(channel)


# Allowed MIME types we actually serve from the media endpoint. Anything
# outside this set is degraded to ``application/octet-stream`` so an
# attacker who somehow gets a signed URL for an unexpected file type can't
# trick the browser into sniffing executable content.
_MEDIA_ALLOWED_MIMES: frozenset[str] = frozenset({
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/svg+xml",
    "video/mp4",
    "video/webm",
    "video/quicktime",
})
_SVG_MEDIA_HEADERS: tuple[tuple[str, str], ...] = (
    (
        "Content-Security-Policy",
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    ),
)

_BYTE_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def _parse_single_byte_range(range_header: str, size: int) -> tuple[int, int]:
    if size <= 0 or "," in range_header:
        raise ValueError("invalid byte range")
    m = _BYTE_RANGE_RE.fullmatch(range_header.strip())
    if m is None:
        raise ValueError("invalid byte range")
    start_text, end_text = m.groups()
    if not start_text and not end_text:
        raise ValueError("invalid byte range")
    if not start_text:
        suffix_length = int(end_text)
        if suffix_length <= 0:
            raise ValueError("invalid byte range")
        start = max(size - suffix_length, 0)
        end = size - 1
    else:
        start = int(start_text)
        end = int(end_text) if end_text else size - 1
        if start >= size or start > end:
            raise ValueError("invalid byte range")
        end = min(end, size - 1)
    return start, end


def sign_media_path(
    abs_path: Path,
    *,
    secret: bytes,
    media_dir: MediaDirProvider = _default_media_dir,
) -> str | None:
    """Return a signed ``/api/media/<sig>/<payload>`` URL for a media-root path."""
    try:
        media_root = media_dir(None).resolve()
        resolved = abs_path.resolve()
        rel = resolved.relative_to(media_root)
    except (OSError, ValueError):
        return None
    payload = b64url_encode(rel.as_posix().encode("utf-8"))
    mac = hmac.new(secret, payload.encode("ascii"), hashlib.sha256).digest()[:16]
    url = f"/api/media/{b64url_encode(mac)}/{payload}"
    if size := read_image_dimensions(resolved):
        width, height = size
        return f"{url}#nb-size={width}x{height}"
    return url


def sign_local_attachment(path: str, *, session_key: str, secret: bytes) -> str:
    """Bind a borrowed path to its session; serving rechecks the current scope."""
    payload = b64url_encode(b"\0" + json.dumps([session_key, path], ensure_ascii=False).encode("utf-8"))
    mac = hmac.new(secret, payload.encode("ascii"), hashlib.sha256).digest()[:16]
    return f"/api/media/{b64url_encode(mac)}/{payload}"


def _saved_snapshot(url: str, name: str, media_dir: MediaDirProvider) -> Path | None:
    """Recover only the versioned copy we staged, never a path or signature supplied by history."""
    match = re.fullmatch(r"/api/media/[\w-]+/([\w-]+)", url, re.ASCII)
    if not match:
        return None
    try:
        relative = b64url_decode(match[1]).decode()
    except ValueError:
        return None
    if not re.fullmatch(r"websocket/[0-9a-f]{20}-" + re.escape(name), relative):
        return None
    return media_dir("websocket") / relative.removeprefix("websocket/")


def sign_or_stage_media_path(
    path: Path,
    *,
    secret: bytes,
    media_dir: MediaDirProvider = _default_media_dir,
    logger: Any | None = None,
    document_ticket: Callable[[Path, os.stat_result], str | None] | None = None,
    saved_url: str | None = None,
) -> dict[str, str] | None:
    """Sign an existing media-root path, or stage an arbitrary file before signing."""
    safe_name = safe_filename(path.name) or "attachment"
    snapshot = None
    if saved_url is not None:
        if document_ticket and media_attachment_kind(path.name) == "file":
            snapshot = _saved_snapshot(saved_url, safe_name, media_dir)
        if not snapshot:
            document_ticket = None
            if not path.is_file():
                return None
    if not snapshot:
        signed = sign_media_path(path, secret=secret, media_dir=media_dir)
        if signed is not None:
            return {"url": signed, "name": path.name}

    def sign_snapshot() -> dict[str, str] | None:
        if not snapshot or snapshot.is_symlink() or not snapshot.is_file():
            return None
        url = sign_media_path(snapshot, secret=secret, media_dir=media_dir)
        return {"url": url, "name": path.name} if url else None

    staged_tmp: Path | None = None
    try:
        resolved = path.resolve()
        if not resolved.is_file():
            return sign_snapshot()
        source_stat = resolved.stat()
        target_dir = media_dir("websocket")
        source_version = "\0".join((
            os.path.normcase(str(resolved)),
            str(source_stat.st_size),
            str(source_stat.st_mtime_ns),
            str(source_stat.st_ctime_ns),
        ))
        source_digest = hashlib.sha256(source_version.encode("utf-8")).hexdigest()[:20]
        staged = target_dir / f"{source_digest}-{safe_name}"
        if snapshot and (snapshot != staged or snapshot.is_symlink()):
            return sign_snapshot()
        if not staged.is_file() or staged.stat().st_size != source_stat.st_size:
            staged_tmp = target_dir / f".{source_digest}-{uuid.uuid4().hex}.tmp"
            shutil.copyfile(resolved, staged_tmp)
            staged_tmp.replace(staged)
            record_image_dimensions(staged)
    except OSError as exc:
        if logger is not None:
            logger.warning("failed to stage outbound media {}: {}", path, exc)
        return None
    finally:
        if staged_tmp is not None:
            staged_tmp.unlink(missing_ok=True)
    signed = sign_media_path(staged, secret=secret, media_dir=media_dir)
    if signed is None:
        return None
    item = {"url": signed, "name": path.name}
    if document_ticket and resolved.name == path.name and media_attachment_kind(path.name) == "file":
        if ticket := document_ticket(resolved, source_stat):
            item["document"] = ticket
    return item


def media_attachment_kind(name: str) -> str:
    """Infer the WebUI media attachment kind from a filename."""
    mime, _ = mimetypes.guess_type(name)
    if mime and mime.startswith("video/"):
        return "video"
    if mime and mime.startswith("image/"):
        return "image"
    return "file"


def signed_media_attachments(
    paths: list[str],
    *,
    saved_urls: list[str] | None,
    sign_path: SignedMediaPath,
) -> list[dict[str, Any]]:
    """Keep every attachment in order, signing only files available at projection time."""
    out: list[dict[str, Any]] = []
    aligned = saved_urls if saved_urls and len(saved_urls) == len(paths) else None
    for index, pstr in enumerate(paths):
        path = Path(pstr)
        try:
            att = sign_path(path, aligned[index] if aligned else "")
        except OSError:
            att = None
        name = (att.get("name") if att else None) or path.name
        url = (att.get("url") if att else None) or ""
        item = {"kind": media_attachment_kind(name), "url": url, "name": name}
        if att and "document" in att:
            item["document"] = att["document"]
        out.append(item)
    return out


def serve_signed_media(
    sig: str,
    payload: str,
    *,
    secret: bytes,
    request: WsRequest | None = None,
    media_dir: MediaDirProvider = _default_media_dir,
    scope_for_session: Callable[[str], WorkspaceScope | None] | None = None,
) -> Response:
    """Serve a signed media URL, including browser-friendly byte ranges."""
    try:
        provided_mac = b64url_decode(sig)
    except (ValueError, binascii.Error):
        return _http_error(401, "invalid signature")
    expected_mac = hmac.new(secret, payload.encode("ascii"), hashlib.sha256).digest()[:16]
    if not hmac.compare_digest(expected_mac, provided_mac):
        return _http_error(401, "invalid signature")
    try:
        rel_bytes = b64url_decode(payload)
        rel_str = rel_bytes.decode("utf-8")
    except (ValueError, binascii.Error, UnicodeDecodeError):
        return _http_error(400, "invalid payload")
    # NUL cannot start a legacy filesystem-relative path.
    borrowed = rel_str.startswith("\0")
    if borrowed:
        try:
            raw_reference: object = json.loads(rel_str[1:])
            if not isinstance(raw_reference, list) or scope_for_session is None:
                return _http_error(400, "invalid local attachment")
            reference = cast(list[object], raw_reference)
            if len(reference) != 2:
                return _http_error(400, "invalid local attachment")
            session_key, path = reference
            if not isinstance(session_key, str) or not isinstance(path, str):
                return _http_error(400, "invalid local attachment")
            scope = scope_for_session(session_key)
            if scope is None:
                return _http_error(404, "attachment unavailable")
            candidate = resolve_file_path(path, scope=scope, literal=True)
        except (ValueError, WebUIFilePreviewError) as exc:
            return _http_error(getattr(exc, "status", 404), "attachment unavailable")
    else:
        try:
            media_root = media_dir(None).resolve()
            candidate = (media_root / rel_str).resolve()
            candidate.relative_to(media_root)
        except (OSError, ValueError):
            return _http_error(404, "not found")
        if not candidate.is_file():
            return _http_error(404, "not found")

    return _serve_media_file(candidate, request=request, borrowed=borrowed)


def _serve_media_file(candidate: Path, *, request: WsRequest | None, borrowed: bool) -> Response:
    mime, _ = mimetypes.guess_type(candidate.name)
    if mime not in _MEDIA_ALLOWED_MIMES:
        mime = "application/octet-stream"
    common_headers = [
        ("Accept-Ranges", "bytes"),
        ("Cache-Control", "no-store" if borrowed else "private, max-age=31536000, immutable"),
        ("X-Content-Type-Options", "nosniff"),
    ]
    if mime == "image/svg+xml":
        common_headers.extend(_SVG_MEDIA_HEADERS)
    try:
        size = candidate.stat().st_size
    except OSError:
        return _http_error(500, "read error")

    range_header = _case_insensitive_header(request.headers, "Range") if request else ""
    if range_header:
        try:
            start, end = _parse_single_byte_range(range_header, size)
        except ValueError:
            return _http_response(
                b"range not satisfiable",
                status=416,
                extra_headers=[
                    ("Accept-Ranges", "bytes"),
                    ("Content-Range", f"bytes */{size}"),
                    ("X-Content-Type-Options", "nosniff"),
                ],
            )
        try:
            length = end - start + 1
            with candidate.open("rb") as fh:
                fh.seek(start)
                body = fh.read(length)
        except OSError:
            return _http_error(500, "read error")
        return _http_response(
            body,
            status=206,
            content_type=mime,
            extra_headers=[
                *common_headers,
                ("Content-Range", f"bytes {start}-{end}/{size}"),
            ],
        )

    try:
        body = candidate.read_bytes()
    except OSError:
        return _http_error(500, "read error")
    return _http_response(body, content_type=mime, extra_headers=common_headers)
