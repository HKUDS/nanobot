"""Bounded staging for binary uploads, independent of WebSocket frame limits.

The HTTP adapter must authenticate before calling ``upload``. ``owner`` must be
server-authenticated identity, never a client-selected ID. References are only
transport state; callers persist the paths returned by ``resolve`` as before.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import stat
import time
from collections.abc import AsyncIterable
from dataclasses import dataclass
from pathlib import Path

from nanobot.channels.websocket.attachment_policy import (
    DOCUMENT_MIME_ALLOWED,
    IMAGE_MIME_ALLOWED,
    MAX_VIDEOS_PER_MESSAGE,
    UPLOAD_IDLE_TIMEOUT_SECONDS,
    UPLOAD_MIME_ALLOWED,
    UPLOAD_TIMEOUT_SECONDS,
    AttachmentIngressLimits,
    validate_upload_batch,
    validate_upload_size,
)
from nanobot.utils.image_dimensions import record_image_dimensions
from nanobot.utils.media_decode import media_destination


class AttachmentUploadError(ValueError):
    """An upload or reference failed validation without consuming the draft."""


@dataclass(frozen=True)
class StagedAttachment:
    owner: str
    path: Path
    mime: str
    size: int
    expires: float


class AttachmentStore:
    """Single-event-loop staging store with disk, count, and lifetime bounds.

    A whole file's declared size is reserved before awaiting its first chunk,
    so concurrent slow uploads cannot bypass the global disk quota. ``prune``
    should also be called periodically by the owning gateway. Committed files
    leave this store and are managed by the existing session media lifecycle.
    """

    def __init__(
        self,
        media_dir: Path,
        *,
        limits: AttachmentIngressLimits | None = None,
        max_pending: int = 128,
        max_pending_bytes: int = 128 * 1024 * 1024,
        ttl_seconds: float = 600,
        upload_timeout: float = UPLOAD_TIMEOUT_SECONDS,
        upload_idle_timeout: float = UPLOAD_IDLE_TIMEOUT_SECONDS,
    ) -> None:
        if min(max_pending, max_pending_bytes, ttl_seconds, upload_timeout, upload_idle_timeout) <= 0:
            raise ValueError("Attachment store bounds must be positive")
        self.media_dir = media_dir
        self.limits = limits or AttachmentIngressLimits()
        self.max_pending = max_pending
        self.max_pending_bytes = max_pending_bytes
        self.ttl_seconds = ttl_seconds
        self.upload_timeout = upload_timeout
        self.upload_idle_timeout = upload_idle_timeout
        self._entries: dict[str, StagedAttachment] = {}
        self._reserved_bytes = 0
        self._active = 0
        self._journal = media_dir / ".pending-attachments"

    async def upload(
        self,
        chunks: AsyncIterable[bytes],
        *,
        owner: str,
        mime: str,
        size: int,
        filename: str | None = None,
    ) -> str:
        """Stream a declared-length binary body and return an opaque reference.

        No body bytes are requested until metadata and capacity are validated.
        The adapter must disable automatic request decompression and reject
        ambiguous framing, and must not buffer the complete body beforehand.
        """
        self.prune()
        if not owner:
            raise AttachmentUploadError("Missing authenticated owner")
        if mime not in UPLOAD_MIME_ALLOWED:
            raise AttachmentUploadError("Unsupported attachment MIME")
        try:
            validate_upload_size(mime, size, limits=self.limits)
        except ValueError as exc:
            raise AttachmentUploadError(str(exc)) from exc
        if self._active + len(self._entries) >= self.max_pending:
            raise AttachmentUploadError("Too many pending attachments")
        if self._reserved_bytes + size > self.max_pending_bytes:
            raise AttachmentUploadError("Pending attachment storage is full")
        self._active += 1
        self._reserved_bytes += size
        path: Path | None = None
        stored = False
        created = False
        marker_created = False
        try:
            self.media_dir.mkdir(parents=True, exist_ok=True)
            path = media_destination(
                self.media_dir, mime,
                filename=filename if mime in DOCUMENT_MIME_ALLOWED else None,
            )
            self._journal.mkdir(parents=True, exist_ok=True)
            (self._journal / path.name).touch(exist_ok=False)
            marker_created = True
            received = 0
            # Exclusive creation prevents accidental overwrite or symlink following.
            with path.open("xb") as output:
                created = True
                async with asyncio.timeout(self.upload_timeout):
                    iterator = aiter(chunks)
                    while True:
                        async with asyncio.timeout(self.upload_idle_timeout):
                            try:
                                chunk = await anext(iterator)
                            except StopAsyncIteration:
                                break
                        received += len(chunk)
                        if received > size:
                            raise AttachmentUploadError("Attachment exceeds declared size")
                        output.write(chunk)
            if received != size:
                raise AttachmentUploadError("Incomplete attachment body")
            if mime in IMAGE_MIME_ALLOWED:
                await asyncio.to_thread(record_image_dimensions, path)
            reference = secrets.token_urlsafe(32)
            self._entries[reference] = StagedAttachment(
                owner, path, mime, size, time.monotonic() + self.ttl_seconds,
            )
            stored = True
            return reference
        finally:
            self._active -= 1
            if not stored:
                self._reserved_bytes -= size
                if path is not None:
                    if created:
                        path.unlink(missing_ok=True)
                    if marker_created:
                        (self._journal / path.name).unlink(missing_ok=True)

    def inspect(self, references: list[str], *, owner: str) -> list[StagedAttachment]:
        """Validate a complete batch without consuming it, allowing send retries."""
        self.prune()
        if len(references) > self.limits.max_count + MAX_VIDEOS_PER_MESSAGE:
            raise AttachmentUploadError("Too many attachments")
        if len(set(references)) != len(references):
            raise AttachmentUploadError("Duplicate attachment reference")
        entries: list[StagedAttachment] = []
        for reference in references:
            entry = self._entries.get(reference)
            if entry is None or not owner or entry.owner != owner:
                raise AttachmentUploadError("Invalid attachment reference")
            entries.append(entry)
        try:
            validate_upload_batch([(e.mime, e.size) for e in entries], limits=self.limits)
        except ValueError as exc:
            raise AttachmentUploadError(str(exc)) from exc
        return entries

    def resolve(self, references: list[str], *, owner: str) -> list[str]:
        return [str(entry.path) for entry in self.inspect(references, owner=owner)]

    def commit(self, references: list[str], *, owner: str) -> list[str]:
        """Transfer validated files to session ownership after message acceptance.

        The caller must not await between resolve, synchronous acceptance, and
        commit. A rejected message must leave references staged for retry.
        """
        paths = self.resolve(references, owner=owner)
        for reference in references:
            entry = self._entries[reference]
            (self._journal / entry.path.name).unlink(missing_ok=True)
            self._reserved_bytes -= self._entries.pop(reference).size
        return paths

    def check_committed_paths(self, paths: list[str]) -> None:
        """Reopen only session-owned upload paths, never client-supplied references."""
        for raw in paths:
            path = Path(raw)
            try:
                if (not path.is_absolute() or path.parent != self.media_dir
                        or path.resolve(strict=True) != self.media_dir.parent.resolve() / self.media_dir.name / path.name
                        or (self._journal / path.name).exists()):
                    raise AttachmentUploadError("Unavailable committed upload")
                fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
                try:
                    info = os.fstat(fd)
                    if not stat.S_ISREG(info.st_mode) or not info.st_size:
                        raise AttachmentUploadError("Unavailable committed upload")
                finally:
                    os.close(fd)
            except OSError as exc:
                raise AttachmentUploadError("Unavailable committed upload") from exc

    def discard_owner(self, owner: str) -> None:
        self.discard([ref for ref, entry in self._entries.items() if entry.owner == owner], owner=owner)

    def discard(self, references: list[str], *, owner: str) -> None:
        for reference in references:
            entry = self._entries.get(reference)
            if entry is not None and entry.owner == owner:
                entry.path.unlink(missing_ok=True)
                (self._journal / entry.path.name).unlink(missing_ok=True)
                self._reserved_bytes -= entry.size
                del self._entries[reference]

    def prune(self) -> None:
        """Remove abandoned uploads; never delete committed session media."""
        now = time.monotonic()
        # Crash remnants retain a marker; committed historical files never do.
        cutoff = time.time() - self.ttl_seconds - self.upload_timeout
        for marker in self._journal.glob("*"):
            if marker.is_file() and marker.stat().st_mtime < cutoff:
                (self.media_dir / marker.name).unlink(missing_ok=True)
                marker.unlink(missing_ok=True)
        for reference, entry in list(self._entries.items()):
            if entry.expires <= now:
                entry.path.unlink(missing_ok=True)
                (self._journal / entry.path.name).unlink(missing_ok=True)
                self._reserved_bytes -= entry.size
                del self._entries[reference]

    def clear(self) -> None:
        """Clean staging after the gateway has stopped accepting uploads."""
        if self._active:
            raise RuntimeError("Stop active uploads before clearing attachment storage")
        for reference, entry in list(self._entries.items()):
            entry.path.unlink(missing_ok=True)
            (self._journal / entry.path.name).unlink(missing_ok=True)
            self._reserved_bytes -= entry.size
            del self._entries[reference]
