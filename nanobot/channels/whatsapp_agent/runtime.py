from __future__ import annotations

import asyncio
import hashlib
import mimetypes
import time
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast
from weakref import ReferenceType, ref

import httpx
from pydantic import Field

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.whatsapp_agent.protocol import (
    ACCEPTED_UPLOAD_MIME,
    API_BASE,
    RATE_LIMITS,
    TEXT_MAX_CHARS,
    USER_AGENT,
    APIError,
    PollBatch,
    WhatsAppAgentAPIError,
    WhatsAppAgentAuthError,
    classify_error,
    media_limit_for,
    normalize_mime,
    outbound_kind_for_mime,
    parse_poll_batch,
    quote_safe_url,
)
from nanobot.channels.whatsapp_agent.protocol import InboundMessage as PlatformMessage
from nanobot.channels.whatsapp_agent.state import WhatsAppAgentState, default_state_dir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.utils.helpers import safe_filename, split_message

_RATE_LIMIT_MARGIN = 1
_RATE_WINDOW_SECONDS = 60.0
_MIN_POLL_GAP_SECONDS = 4.1
_DEFAULT_POLL_LIMIT = 50
# WhatsApp clears the indicator after 25 seconds even if the agent is still working.
_TYPING_REFRESH_SECONDS = 20.0
_BACKOFF_MAX_SECONDS = 60.0
_POLL_REPLACED_SLEEP_SECONDS = 10.0
_BAD_REQUEST_SLEEP_SECONDS = 60.0
CREATOR_CHAT_ID = "creator"
AUTH_FAILURE_MESSAGE = ("WhatsApp Agent API token was rejected. Regenerate it in WhatsApp → "
    "Settings → Agents → the agent's chat → Chat info → API key, then update " "channels.whatsapp_agent.token.")
_MEDIA_PLACEHOLDERS = {"image": "[image]", "video": "[video]", "sticker": "[sticker]",
    "audio": "[voice note]", "document": "[document]"}

class WhatsAppAgentConfig(Base):
    """WhatsApp Agent Platform channel configuration."""
    enabled: bool = False
    token: str = ""
    allow_from: list[str] = Field(default_factory=list)
    state_dir: str = ""
    poll_timeout: int = Field(default=25, ge=0, le=25)
    mark_read: bool = True
    typing_indicator: bool = True
    download_media: bool = True
    delete_media_after_download: bool = False
    max_media_mb: int = Field(default=16, ge=1, le=16)
    retry_ambiguous_sends: bool = False
    send_progress: bool = False
    send_tool_hints: bool = False

class _RollingWindowLimiter:
    def __init__(self, limits: dict[str, int], margin: int) -> None:
        self._limits = {method: max(limit - margin, 1) for method, limit in limits.items()}
        self._events: dict[str, deque[float]] = {}

    async def acquire(self, method: str) -> None:
        limit = self._limits.get(method, 1)
        while True:
            now = time.monotonic()
            events = self._events.setdefault(method, deque())
            while events and now - events[0] >= _RATE_WINDOW_SECONDS:
                events.popleft()
            if len(events) < limit:
                events.append(now)
                return
            await asyncio.sleep(_RATE_WINDOW_SECONDS - (now - events[0]) + 0.05)

@dataclass
class _PendingSend:
    message: ReferenceType[OutboundMessage]
    next_part: int = 0

class WhatsAppAgentChannel(BaseChannel):
    name = "whatsapp_agent"
    display_name = "WhatsApp Agent Platform"

    @classmethod
    def default_config(cls) -> dict[str, Any]: return WhatsAppAgentConfig().model_dump(by_alias=True)

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = WhatsAppAgentConfig.model_validate(config)
        super().__init__(config, bus)
        self._client: httpx.AsyncClient | None = None
        self._limiter = _RollingWindowLimiter(RATE_LIMITS, _RATE_LIMIT_MARGIN)
        self._state = WhatsAppAgentState()
        self._typing_task: asyncio.Task[None] | None = None
        self._pending_sends: dict[int, _PendingSend] = {}

    def progress_transport_defaults(self) -> tuple[bool, bool]: return self.config.send_progress, self.config.send_tool_hints

    def should_retry_send_error(self, error: Exception) -> bool:
        if isinstance(error, WhatsAppAgentAuthError):
            return False
        if isinstance(error, WhatsAppAgentAPIError):
            return True if error.error.retryable else bool(self.config.retry_ambiguous_sends) if error.error.ambiguous else False
        return True if isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout)) else bool(self.config.retry_ambiguous_sends) if isinstance(error, httpx.HTTPError) else True

    def start_error_message(self, error: Exception) -> str | None: return AUTH_FAILURE_MESSAGE if isinstance(error, WhatsAppAgentAuthError) else None

    def _new_http_client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(timeout=httpx.Timeout(max(self.config.poll_timeout + 15.0, 40.0), connect=15.0),
            follow_redirects=False, trust_env=False, headers={"User-Agent": USER_AGENT})

    def _auth_headers(self) -> dict[str, str]: return {"Authorization": f"Bearer {self.config.token}"}

    async def _request(self, method: str, path: str, *, method_key: str,
        params: dict[str, Any] | None = None, json_body: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None, data: dict[str, Any] | None = None) -> tuple[int, Any]:
        if (client := self._client) is None:
            raise ChannelNotReadyError("WhatsApp Agent Platform channel is not connected")
        await self._limiter.acquire(method_key)
        response = await client.request(method, f"{API_BASE}{path}", params=params, json=json_body,
            files=files, data=data, headers=self._auth_headers())
        if response.status_code == 204:
            return 204, None
        payload: Any = None
        if response.content:
            with suppress(ValueError):
                payload = response.json()
        return response.status_code, payload

    async def _request_ok(self, method: str, path: str, *, method_key: str, json_body: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None, data: dict[str, Any] | None = None) -> Any:
        status_code, payload = await self._request(method, path, method_key=method_key, json_body=json_body,
            files=files, data=data)
        if 200 <= status_code < 300:
            return payload
        error = classify_error(status_code, payload, media_endpoint=method_key == "media")
        if error.invalid_token:
            raise WhatsAppAgentAuthError(str(error))
        raise WhatsAppAgentAPIError(error)

    def _state_path(self) -> Path:
        configured = self.config.state_dir.strip()
        return (Path(configured).expanduser() if configured else default_state_dir()) / "state.json"

    def _load_state(self) -> None:
        self._state = WhatsAppAgentState.load(self._state_path())
        if self._state.reset_for_token(self.config.token):
            self.logger.info("WhatsApp Agent token changed; restarting the poll cursor")

    def _persist(self) -> None: self._state.save(self._state_path())

    async def start(self) -> None:
        if not self.config.token.strip():
            raise WhatsAppAgentAuthError("WhatsApp Agent Platform requires a token. Create an agent in "
                "WhatsApp → Settings → Agents, then copy its API key.")
        self._load_state()
        self._client, self._running = self._new_http_client(), True
        backoff, last_poll, loop = 1.0, 0.0, asyncio.get_running_loop()
        self.logger.info("Starting WhatsApp Agent Platform channel (long-poll, timeout={}s)", self.config.poll_timeout)
        try:
            while self._running:
                if (gap := loop.time() - last_poll) < _MIN_POLL_GAP_SECONDS:
                    await asyncio.sleep(_MIN_POLL_GAP_SECONDS - gap)
                last_poll = loop.time()
                try:
                    batch = await self._poll_once()
                    backoff = 1.0
                    if batch is not None:
                        await self._process_batch(batch)
                except asyncio.CancelledError:
                    raise
                except WhatsAppAgentAuthError:
                    self._running = False
                    raise
                except WhatsAppAgentAPIError as exc:
                    err = exc.error
                    if err.poll_replaced:
                        self.logger.error("Another poller replaced this WhatsApp Agent poll (409). "
                            "Run a single gateway instance per agent token. {}", err)
                        await asyncio.sleep(_POLL_REPLACED_SLEEP_SECONDS)
                    elif err.rate_limited or err.status_code >= 500:
                        self.logger.warning("WhatsApp Agent poll failed; backing off: {}", err)
                        await asyncio.sleep(backoff)
                        backoff = min(backoff * 2, _BACKOFF_MAX_SECONDS)
                    else:
                        self.logger.error("WhatsApp Agent poll rejected: {}", err)
                        await asyncio.sleep(_BAD_REQUEST_SLEEP_SECONDS)
                except httpx.HTTPError as exc:
                    self.logger.warning("WhatsApp Agent poll transport error: {}", exc)
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, _BACKOFF_MAX_SECONDS)
        finally:
            self._running = False
            await self._stop_typing()
            await self._close_client()

    async def stop(self) -> None:
        self._running = False
        await self._stop_typing()
        await self._close_client()
        self._persist()

    async def _close_client(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            await client.aclose()

    async def _poll_once(self) -> PollBatch | None:
        if self._state.offset is None:
            # Repeating a poll without an offset after a 204 skips intervening messages.
            self._state.offset = 0
            self._state.ignore_before = int(time.time())
            self._persist()
        status_code, payload = await self._request("GET", "/updates", method_key="updates",
            params={"limit": _DEFAULT_POLL_LIMIT, "timeout": self.config.poll_timeout, "offset": self._state.offset})
        if status_code == 204:
            return None
        if status_code != 200:
            error = classify_error(status_code, payload)
            if error.invalid_token:
                raise WhatsAppAgentAuthError(str(error))
            raise WhatsAppAgentAPIError(error)
        return parse_poll_batch(payload)

    async def _process_batch(self, batch: PollBatch) -> None:
        for receipt in batch.statuses:
            self._state.note_status(receipt.wamid, receipt.status)
        for message in batch.messages:
            if (self._state.ignore_before is not None and (
                message.timestamp is None or message.timestamp < self._state.ignore_before)
                or self._state.has_message(message.wamid)):
                continue
            # Polling doesn't consume updates, but a read receipt can delete one on the server.
            self._state.note_message(message.wamid)
            self._persist()
            try:
                await self._dispatch(message)
            except asyncio.CancelledError:
                raise
            except Exception:
                self.logger.exception("Failed to handle WhatsApp Agent message {}", message.wamid)
        if batch.next_offset is not None:
            self._state.accept_offset(batch.next_offset)
        self._persist()

    async def _dispatch(self, message: PlatformMessage) -> None:
        if message.kind == "reaction":
            self.logger.debug("Ignoring reaction from {} to {}", message.sender, message.reaction_to)
            return
        if not message.is_user_authored:
            return
        if message.kind == "unknown":
            self.logger.warning("Ignoring unsupported WhatsApp Agent message type")
            return
        # Re-registration can change the creator ID. Only the latest ID is valid in `to`.
        self._state.note_creator(message.sender)
        if self.config.mark_read or self.config.typing_indicator:
            await self._acknowledge(message.wamid)
        media_paths, content = await self._materialize(message)
        await self._handle_message(sender_id=message.sender, chat_id=CREATOR_CHAT_ID, content=content,
            media=media_paths, metadata={"message_id": message.wamid, "origin_message_id": message.wamid,
            "wa_id": message.sender}, is_dm=True)

    async def _acknowledge(self, wamid: str) -> None:
        body: dict[str, Any] = {"messaging_product": "whatsapp", "status": "read", "message_id": wamid,
            **({"typing_indicator": {"type": "text"}} if self.config.typing_indicator else {})}
        try:
            await self._request_ok("POST", "/statuses", method_key="statuses", json_body=body)
        except WhatsAppAgentAuthError:
            raise
        except Exception as exc:
            self.logger.debug("Read/typing receipt failed for {}: {}", wamid, exc)
            return
        if self.config.typing_indicator:
            self._start_typing(wamid)

    def _start_typing(self, wamid: str) -> None:
        prev, self._typing_task = self._typing_task, None
        if prev is not None and not prev.done():
            prev.cancel()
        async def _refresh() -> None:
            try:
                while True:
                    await asyncio.sleep(_TYPING_REFRESH_SECONDS)
                    await self._request("POST", "/statuses", method_key="statuses", json_body={
                        "messaging_product": "whatsapp", "status": "read", "message_id": wamid,
                        "typing_indicator": {"type": "text"}})
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.logger.debug("Typing refresh stopped for {}: {}", wamid, exc)
        self._typing_task = asyncio.create_task(_refresh(), name="whatsapp-agent-typing")

    async def _stop_typing(self) -> None:
        task, self._typing_task = self._typing_task, None
        if task is not None and not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def _materialize(self, message: PlatformMessage) -> tuple[list[str], str]:
        caption = message.text or (message.media.caption if message.media else "")
        if message.media is None or not self.config.download_media:
            return [], caption
        if (path := await self._download_media(message)) is None:
            return [], caption or _MEDIA_PLACEHOLDERS.get(message.kind, "[attachment]")
        if message.kind == "audio" and message.media.voice:
            tr = (await self.transcribe_audio(path)).strip()
            return [str(path)], tr or caption or "[voice note]"
        if not (content := caption):
            label = _MEDIA_PLACEHOLDERS.get(message.kind, "[attachment]")
            content = f"{label} {message.media.filename}" if message.media.filename else label
        return [str(path)], content

    async def _download_media(self, message: PlatformMessage) -> Path | None:
        if (media := message.media) is None:
            return None
        limit = min(media_limit_for(message.kind), self.config.max_media_mb * 1024 * 1024)
        try:
            metadata = await self._request_ok("GET", f"/media/{media.media_id}", method_key="media")
        except WhatsAppAgentAuthError:
            raise
        except Exception as exc:
            self.logger.warning("Could not fetch metadata for media {}: {}", media.media_id, exc)
            return None
        url = str((cast(dict[str, Any], metadata) if isinstance(metadata, dict) else {}).get("url") or "")
        safe, reason = quote_safe_url(url)
        if not safe:
            self.logger.error("Refusing unsafe WhatsApp Agent media URL: {}", reason)
            return None
        try:
            content = await self._fetch_media_bytes(url, limit)
        except Exception as exc:
            self.logger.warning("Media download failed for {}: {}", media.media_id, exc)
            return None
        if media.sha256_base64:
            import base64
            expected: bytes | None = None
            try:
                expected = base64.b64decode(media.sha256_base64, validate=True)
            except Exception:
                with suppress(ValueError):
                    expected = bytes.fromhex(media.sha256_base64)
            if expected is not None and hashlib.sha256(content).digest() != expected:
                self.logger.error("Discarding WhatsApp Agent media {}: sha256 mismatch", media.media_id)
                return None
        from nanobot.config.paths import get_media_dir
        suffix = (Path(media.filename).suffix if media.filename else "") or mimetypes.guess_extension(media.mime_type or "") or ".bin"
        name = safe_filename(Path(media.filename).stem) if media.filename else message.wamid
        digest = hashlib.sha256(message.wamid.encode("utf-8")).hexdigest()[:12]
        path = get_media_dir(self.name) / f"{name}-{digest}{suffix}"
        try:
            path.write_bytes(content)
        except OSError:
            self.logger.exception("Failed to store WhatsApp Agent media")
            return None
        if self.config.delete_media_after_download:
            with suppress(Exception):
                await self._request("DELETE", f"/media/{media.media_id}", method_key="media")
        return path

    async def _fetch_media_bytes(self, url: str, limit: int) -> bytes:
        if (client := self._client) is None:
            raise RuntimeError("WhatsApp Agent Platform channel is not connected")
        await self._limiter.acquire("media")
        async with client.stream("GET", url, headers=self._auth_headers(), follow_redirects=False) as response:
            response.raise_for_status()
            declared = response.headers.get("content-length")
            if declared and declared.isdigit() and int(declared) > limit:
                raise ValueError(f"declared media size exceeds the {limit}-byte limit")
            chunks: list[bytes] = []
            total = 0
            async for chunk in response.aiter_bytes():
                total += len(chunk)
                if total > limit:
                    raise ValueError(f"media exceeds the {limit}-byte limit")
                chunks.append(chunk)
        return b"".join(chunks)

    async def send(self, msg: OutboundMessage) -> None:
        if isinstance(msg.event, ContextCompactionEvent) and not (msg.event.notify or self.show_compaction_notices):
            return
        if not (to := self._state.creator_id or ""):
            raise ChannelNotReadyError("No creator identifier is known yet; wait for an inbound message.")
        await self._stop_typing()
        quote = msg.metadata.get("message_id") or msg.metadata.get("origin_message_id")
        reply_to = quote if isinstance(quote, str) and quote else None
        chunks = split_message(msg.content, TEXT_MAX_CHARS)
        key = id(msg)
        if (pending := self._pending_sends.get(key)) is None:
            pending = self._pending_sends[key] = _PendingSend(ref(msg, lambda _: self._pending_sends.pop(key, None)))
        try:
            for index, chunk in enumerate(chunks):
                if index >= pending.next_part:
                    await self._send_text(to, chunk, reply_to if index == 0 else None)
                    pending.next_part = index + 1
            for index, media_path in enumerate(msg.media or [], start=len(chunks)):
                if index >= pending.next_part:
                    await self._send_media(to, media_path)
                    pending.next_part = index + 1
        except asyncio.CancelledError:
            self._pending_sends.pop(key, None)
            raise
        except Exception as exc:
            if isinstance(exc, ChannelNotReadyError) and pending.next_part:
                raise RuntimeError("WhatsApp Agent connection closed after partial delivery") from exc
            if not self.should_retry_send_error(exc):
                self._pending_sends.pop(key, None)
            raise
        else:
            self._pending_sends.pop(key, None)

    async def _send_text(self, to: str, body: str, reply_to: str | None) -> None:
        payload: dict[str, Any] = {"messaging_product": "whatsapp", "to": to, "type": "text", "text": {"body": body}}
        if reply_to:
            # Inbound quote context uses id, but the send endpoint requires message_id.
            payload["context"] = {"message_id": reply_to}
        self._remember_sent(await self._request_ok("POST", "/messages", method_key="messages", json_body=payload))

    def _remember_sent(self, response: Any) -> None:
        if (isinstance(response, dict) and isinstance(raw := cast(dict[str, Any], response).get("messages"), list)
            and raw and isinstance(first := cast(list[object], raw)[0], dict)
            and (wamid := str(cast(dict[str, Any], first).get("id") or ""))):
            self._state.note_status(wamid, "sent")

    async def _send_media(self, to: str, media_path: str) -> None:
        path = Path(media_path).expanduser()
        if not path.is_file():
            self.logger.warning("Skipping missing WhatsApp Agent media: {}", media_path)
            return
        size = path.stat().st_size
        mime_type = normalize_mime(mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        if mime_type not in ACCEPTED_UPLOAD_MIME:
            mime_type = "application/octet-stream"
        kind = outbound_kind_for_mime(mime_type)
        limit = min(media_limit_for(kind), self.config.max_media_mb * 1024 * 1024)
        if size > limit:
            self.logger.error("Skipping {} ({} bytes) for {}: exceeds the {}-byte limit", path.name, size, kind, limit)
            return
        media_object: dict[str, Any] = {"id": await self._upload_media(path, mime_type),
            **({"filename": path.name} if kind == "document" else {})}
        payload = {
            "messaging_product": "whatsapp",
            "to": to,
            "type": kind,
            # WhatsApp validates even unused media objects, not just the one selected by type.
            kind: media_object,
        }
        self._remember_sent(await self._request_ok("POST", "/messages", method_key="messages", json_body=payload))

    async def _upload_media(self, path: Path, mime_type: str) -> str:
        with path.open("rb") as handle:
            payload = await self._request_ok("POST", "/media", method_key="media",
                data={"messaging_product": "whatsapp", "type": mime_type},
                files={"file": (path.name, handle, mime_type)})
        if not (media_id := str((cast(dict[str, Any], payload) if isinstance(payload, dict) else {}).get("id") or "")):
            raise WhatsAppAgentAPIError(APIError(status_code=0, code=0,
                message="Media upload returned no id", details="", fbtrace_id=""))
        return media_id
__all__ = ["CREATOR_CHAT_ID", "WhatsAppAgentChannel", "WhatsAppAgentConfig"]
