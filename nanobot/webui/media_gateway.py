from __future__ import annotations

import json
import os
import secrets
from collections.abc import Callable
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet, InvalidToken
from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.config.paths import get_media_dir
from nanobot.security.workspace_access import WorkspaceScope
from nanobot.webui.file_preview import file_preview_payload
from nanobot.webui.media_api import (
    media_attachment_kind,
    serve_signed_media,
    sign_local_attachment,
    sign_media_path,
    sign_or_stage_media_path,
    signed_media_attachments,
)
from nanobot.webui.transcript import rewrite_local_markdown_images


def _default_media_dir(channel: str | None) -> Path:
    return get_media_dir(channel)


def _document_identity(info: os.stat_result) -> list[int]:
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


class WebUIMediaGateway:
    def __init__(
        self,
        *,
        workspace_path: Path,
        logger: Any,
        media_dir: Callable[[str | None], Path] | None = None,
        secret: bytes | None = None,
        scope_for_session: Callable[[str], WorkspaceScope | None] | None = None,
    ) -> None:
        self.workspace_path = workspace_path
        self.logger = logger
        self._media_dir: Callable[[str | None], Path] = media_dir or _default_media_dir
        self.secret = secret or secrets.token_bytes(32)
        self._scope_for_session = scope_for_session
        self._documents = (
            Fernet(Fernet.generate_key()) if os.getenv("NANOBOT_DESKTOP_DOCUMENTS") == "1" else None
        )

    def serve_signed_media(
        self,
        sig: str,
        payload: str,
        *,
        request: WsRequest | None = None,
        scope_for_session: Callable[[str], WorkspaceScope | None] | None = None,
    ) -> Response:
        return serve_signed_media(
            sig,
            payload,
            secret=self.secret,
            request=request,
            media_dir=self._media_dir,
            scope_for_session=scope_for_session,
        )

    def sign_or_stage_media_path(
        self, path: Path, *, session_key: str = "", saved_url: str | None = None,
    ) -> dict[str, str] | None:
        documents = self._documents

        def ticket(source: Path, info: os.stat_result) -> str | None:
            assert documents is not None
            scope = self._scope_for_session(session_key) if self._scope_for_session else None
            if not scope or not source.is_relative_to(scope.project_path.resolve()):
                return None
            ref = json.dumps([session_key, str(source), _document_identity(info)], ensure_ascii=False)
            return documents.encrypt(ref.encode()).decode("ascii")

        return sign_or_stage_media_path(
            path,
            secret=self.secret,
            media_dir=self._media_dir,
            logger=self.logger,
            document_ticket=ticket if documents and session_key else None,
            saved_url=saved_url,
        )

    def resolve_document(
        self, ticket: str, scope_for_session: Callable[[str], WorkspaceScope | None],
    ) -> Path | None:
        if not self._documents or not ticket:
            return None
        try:
            session_key, raw, identity = json.loads(self._documents.decrypt(ticket))
        except (InvalidToken, ValueError):
            return None
        scope = scope_for_session(session_key)
        source = Path(raw)
        try:
            if not scope or not source.is_relative_to(scope.project_path.resolve()):
                return None
            if source.resolve(strict=True) != source or not source.is_file():
                return None
            return source if _document_identity(source.stat()) == identity else None
        except (OSError, RuntimeError):
            return None

    def rewrite_local_markdown_images(self, text: str) -> str:
        return rewrite_local_markdown_images(
            text,
            workspace_path=self.workspace_path,
            media_dir=self._media_dir(None) if "![" in text else None,
            sign_path=self.sign_or_stage_media_path,
        )

    def augment_transcript_media(
        self, paths: list[str], saved_urls: list[str] | None = None, *, session_key: str = "",
    ) -> list[dict[str, Any]]:
        return signed_media_attachments(
            paths,
            saved_urls=saved_urls,
            sign_path=lambda path, url: self.sign_or_stage_media_path(path, session_key=session_key, saved_url=url),
        )

    def file_preview(self, path: str | None, *, scope: WorkspaceScope, session_key: str) -> dict[str, Any]:
        preview = file_preview_payload(path, scope=scope)
        if preview["kind"] in {"video", "download"}:
            preview["url"] = self.local_attachment_url(preview["path"], session_key=session_key)
        return preview

    def local_attachment_url(self, path: str, *, session_key: str) -> str:
        return sign_local_attachment(path, session_key=session_key, secret=self.secret)

    def augment_transcript_user_media(
        self, paths: list[str], local_paths: list[str], *, session_key: str,
    ) -> list[dict[str, Any]]:
        local = set(local_paths)
        media: list[dict[str, Any]] = []
        for raw in paths:
            path = Path(raw)
            try:
                if not path.is_file():
                    url = ""
                elif raw in local:
                    url = self.local_attachment_url(raw, session_key=session_key)
                else:
                    url = sign_media_path(path, secret=self.secret, media_dir=self._media_dir) or ""
            except OSError:
                url = ""
            media.append({"kind": media_attachment_kind(path.name), "name": path.name, "url": url})
        return media
