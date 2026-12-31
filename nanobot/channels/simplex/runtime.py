from __future__ import annotations

import asyncio
import base64
import json
import time
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import Field, model_validator

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.simplex.client import SimplexClient, SimplexCommandError
from nanobot.config.paths import get_media_dir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.security.network import is_loopback_host
from nanobot.utils.helpers import safe_filename, split_message

# simplex-chat rejects messages above about 15.6 KB of encoded JSON.
_MAX_TEXT_BYTES = 15_000
_RETRY_DELAYS_S = (1, 5, 10, 30)
_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
_MAX_PREVIEW_CHARS = 12_000
_MAX_REPLY_CONTEXT_CHARS = 4000
# Every live update is a separate message to each recipient.
_STREAM_INTERVAL_S = 2.0


class SimplexConfig(Base):
    enabled: bool = False
    ws_url: str = "ws://127.0.0.1:5225"
    allow_insecure_remote_ws: bool = False
    link_type: Literal["one-time", "address"] = "one-time"
    allow_from: list[str] = Field(default_factory=list)
    group_policy: Literal["mention", "open"] = "mention"
    streaming: bool = True
    reply_to_message: bool = False
    react_emoji: str = "👍"

    @model_validator(mode="after")
    def _check_endpoint(self) -> SimplexConfig:
        url = urlsplit(self.ws_url)
        if url.scheme not in ("ws", "wss") or not url.hostname:
            raise ValueError("simplex wsUrl must be a ws:// or wss:// URL")
        if url.scheme == "ws" and not is_loopback_host(url.hostname) and not self.allow_insecure_remote_ws:
            raise ValueError(
                "simplex wsUrl sends unencrypted traffic to another host; use wss:// or set allowInsecureRemoteWs"
            )
        return self

    @property
    def endpoint(self) -> str:
        url = urlsplit(self.ws_url)
        return f"{url.scheme}://{url.netloc.rpartition('@')[2]}"


@dataclass
class _Stream:
    id: str | None
    text: str = ""
    item_id: int | None = None
    shown: str = ""
    shown_at: float = 0.0


def split_text(text: str) -> list[str]:
    size = len(json.dumps(text, ensure_ascii=False).encode("utf-8"))
    if size <= _MAX_TEXT_BYTES:
        return [text]
    parts = split_message(text, max(1, len(text) * _MAX_TEXT_BYTES // size))
    return [chunk for part in parts for chunk in split_text(part)]


def _text(text: str) -> dict[str, Any]:
    return {"type": "text", "text": text}


def _record(value: object) -> dict[str, Any]:
    return cast(dict[str, Any], value) if isinstance(value, dict) else {}


def _contact_sender_id(contact: dict[str, Any]) -> str | None:
    # A recreated simplex-chat database reuses contact IDs, so an ID alone could inherit an old approval.
    contact_id, created_at = contact.get("contactId"), contact.get("createdAt")
    if not isinstance(contact_id, int) or not isinstance(created_at, str):
        return None
    created = "".join(char for char in created_at if char.isdigit())
    return f"contact:{contact_id}:{created}" if created else None


def _chat_ref(chat: dict[str, Any]) -> str | None:
    if chat.get("type") == "direct":
        return f"@{_record(chat.get('contact')).get('contactId')}"
    if chat.get("type") == "group" and not chat.get("groupChatScope"):
        return f"#{_record(chat.get('groupInfo')).get('groupId')}"
    return None


def _reply_context(item: dict[str, Any]) -> str | None:
    quoted = _record(item.get("quotedItem"))
    text = str(_record(quoted.get("content")).get("text") or "")
    if not text:
        return None
    if len(text) > _MAX_REPLY_CONTEXT_CHARS:
        text = text[:_MAX_REPLY_CONTEXT_CHARS] + "..."
    from_bot = _record(quoted.get("chatDir")).get("type") in ("directSnd", "groupSnd")
    return f"[Reply to bot: {text}]" if from_bot else f"[Reply to: {text}]"


def _image_preview(path: str) -> str | None:
    from PIL import Image, ImageOps

    try:
        with Image.open(path) as source:
            if source.format not in ("JPEG", "PNG", "GIF", "WEBP"):
                return None
            image = ImageOps.exif_transpose(source).convert("RGB")
        for size in (256, 160, 96, 48):
            image.thumbnail((size, size))
            output = BytesIO()
            image.save(output, "JPEG", quality=60)
            preview = "data:image/jpg;base64," + base64.b64encode(output.getvalue()).decode()
            if len(preview) <= _MAX_PREVIEW_CHARS:
                return preview
    except (OSError, ValueError, Image.DecompressionBombError):
        pass
    return None


async def _media_payload(path: str) -> tuple[dict[str, Any], str | None]:
    if path.startswith(("http://", "https://")):
        return {"type": "text", "text": path}, None
    if preview := await asyncio.to_thread(_image_preview, path):
        return {"type": "image", "text": "", "image": preview}, path
    return {"type": "file", "text": ""}, path


def _addresses_bot(item: dict[str, Any]) -> bool:
    quoted = _record(_record(item.get("quotedItem")).get("chatDir"))
    return bool(_record(item.get("meta")).get("userMention")) or quoted.get("type") == "groupSnd"


class SimplexChannel(BaseChannel):
    name = "simplex"
    display_name = "SimpleX Chat"

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        return SimplexConfig().model_dump(by_alias=True)

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = SimplexConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: SimplexConfig = config
        self._client: SimplexClient | None = None
        self._user_id: int | None = None
        self._live_items: set[tuple[str, Any]] = set()
        self._reactions: set[tuple[str, str]] = set()
        self._streams: dict[str, _Stream] = {}

    async def start(self) -> None:
        self._running = True
        failures = 0
        while self._running:
            try:
                await self._run_connection()
                failures = 0
                self.logger.info("Disconnected from simplex-chat")
            except Exception as exc:
                self.logger.warning("SimpleX connection to {} failed: {}", self.config.endpoint, exc)
            if self._running:
                await asyncio.sleep(_RETRY_DELAYS_S[min(failures, len(_RETRY_DELAYS_S) - 1)])
                failures += 1

    async def stop(self) -> None:
        self._running = False
        if self._client is not None:
            await self._client.close()

    async def _run_connection(self) -> None:
        async with SimplexClient.open(self.config.ws_url) as client:
            self._user_id = await self._identify(client)
            self._client = client
            try:
                self.logger.info("Connected to simplex-chat")
                # simplex-chat sends each event once, so finish the received ones even after a disconnect.
                async for event in client.events():
                    try:
                        await self._handle_event(event)
                    except Exception:
                        self.logger.exception("Failed to handle SimpleX event {}", event.get("type"))
            finally:
                self._client = None

    @staticmethod
    async def _identify(client: SimplexClient) -> int:
        version = await client.command("/version")
        if version.get("type") != "versionInfo":
            raise RuntimeError("the endpoint is not simplex-chat")
        user_id = _record((await client.command("/user")).get("user")).get("userId")
        if not isinstance(user_id, int):
            raise RuntimeError("simplex-chat has no active user profile")
        return user_id

    async def _handle_event(self, event: dict[str, Any]) -> None:
        event_type = event.get("type")
        if event_type == "newChatItems":
            for item in cast(list[object], event.get("chatItems") or []):
                try:
                    await self._on_item(_record(item))
                except Exception:
                    self.logger.exception("Failed to handle a SimpleX message")
        elif event_type == "chatItemUpdated":
            # The SimpleX API docs describe chatItemUpdate, but releases up to 7.1.7 send chatItem.
            await self._on_item(_record(event.get("chatItemUpdate") or event.get("chatItem")), updated=True)
        elif event_type == "rcvFileComplete":
            await self._on_item(_record(event.get("chatItem")), received=True)
        elif event_type in ("rcvFileError", "rcvFileSndCancelled"):
            await self._on_item(_record(event.get("chatItem_") or event.get("chatItem")), received=False)
        elif event_type == "sndFileError":
            self.logger.warning("SimpleX file upload failed: {}", event.get("errorMessage"))
        elif event_type == "receivedContactRequest" and self.config.link_type == "address":
            request_id = _record(event.get("contactRequest")).get("contactRequestId")
            await self._require_client().command(f"/_accept {request_id}")
        elif event_type == "receivedGroupInvitation":
            await self._on_group_invitation(event)

    async def _on_group_invitation(self, event: dict[str, Any]) -> None:
        sender_id = _contact_sender_id(_record(event.get("contact")))
        if sender_id is None or not self.is_allowed(sender_id):
            self.logger.warning("Ignored a SimpleX group invitation from unapproved sender {}", sender_id)
            return
        group_id = _record(event.get("groupInfo")).get("groupId")
        await self._require_client().command(f"/_join #{group_id}")

    async def _on_item(
        self, entry: dict[str, Any], *, updated: bool = False, received: bool | None = None,
    ) -> None:
        chat, item = _record(entry.get("chatInfo")), _record(entry.get("chatItem"))
        meta = _record(item.get("meta"))
        chat_id, item_id = _chat_ref(chat), meta.get("itemId")
        if _record(item.get("content")).get("type") != "rcvMsgContent" or chat_id is None:
            return

        # A live message is resent as updates while its author types; only the last one is complete.
        key = (chat_id, item_id)
        if meta.get("itemLive"):
            self._live_items.add(key)
            return
        if updated and key not in self._live_items:
            return
        self._live_items.discard(key)

        text = str(_record(_record(item.get("content")).get("msgContent")).get("text") or "").strip()
        file = _record(item.get("file"))
        is_group = chat_id.startswith("#")
        if not (text or file) or (
            is_group and self.config.group_policy == "mention" and not _addresses_bot(item)
        ):
            return
        if is_group:
            member = _record(_record(item.get("chatDir")).get("groupMember"))
            sender_id = await self._member_sender_id(member)
            text = f"{member.get('localDisplayName') or 'member'}: {text}".rstrip()
        else:
            sender_id = _contact_sender_id(_record(chat.get("contact")))
        if sender_id is None:
            self.logger.warning("Ignored a SimpleX message without a stable sender ID in {}", chat_id)
            return

        parts, media = [text] if text else [], []
        if self.is_allowed(sender_id):
            if file:
                # simplex-chat repeats the whole item once the download ends, even after a restart.
                if received is None and await self._download(file):
                    return
                note, media = await self._attachment(item, file, received=bool(received))
                parts.append(note)
            if context := _reply_context(item):
                parts.insert(0, context)
            await self._react(chat_id, str(item_id))
        elif received is not None:
            return
        await self._handle_message(
            sender_id=sender_id,
            chat_id=chat_id,
            content="\n".join(parts),
            media=media,
            metadata={"message_id": str(item_id), "is_group": is_group},
            is_dm=not is_group,
        )

    async def _download(self, file: dict[str, Any]) -> bool:
        if int(file.get("fileSize") or 0) > _MAX_ATTACHMENT_BYTES:
            return False
        name = safe_filename(str(file.get("fileName") or "attachment"))[-100:]
        path = get_media_dir("simplex") / f"{uuid4().hex[:12]}_{name}"
        try:
            response = await self._require_client().command(f"/freceive {file.get('fileId')} encrypt=off {path}")
        except SimplexCommandError as exc:
            # simplex-chat started with --auto-accept-files is already downloading it.
            if "fileAlreadyReceiving" in exc.kinds:
                return True
            self.logger.warning("Could not download a SimpleX file: {}", exc)
            return False
        return response.get("type") == "rcvFileAccepted"

    async def _attachment(
        self, item: dict[str, Any], file: dict[str, Any], *, received: bool,
    ) -> tuple[str, list[str]]:
        kind = str(_record(_record(item.get("content")).get("msgContent")).get("type"))
        if kind not in ("image", "video", "voice"):
            kind = "file"
        path = str(_record(file.get("fileSource")).get("filePath") or "")
        if not received or not Path(path).is_file():
            reason = "too large" if int(file.get("fileSize") or 0) > _MAX_ATTACHMENT_BYTES else "download failed"
            return f"[{kind}: {file.get('fileName')} - {reason}]", []
        if kind == "voice" and (transcription := await self.transcribe_audio(path)):
            return f"[transcription: {transcription}]", [path]
        return f"[{kind}: {path}]", [path]

    async def _react(self, chat_id: str, item_id: str) -> None:
        if self.config.react_emoji and await self._set_reaction(chat_id, item_id, on=True):
            self._reactions.add((chat_id, item_id))

    async def _clear_reaction(self, chat_id: str, metadata: dict[str, Any]) -> None:
        key = (chat_id, str(metadata.get("message_id")))
        if key in self._reactions:
            self._reactions.discard(key)
            await self._set_reaction(*key, on=False)

    async def _set_reaction(self, chat_id: str, item_id: str, *, on: bool) -> bool:
        reaction = json.dumps({"type": "emoji", "emoji": self.config.react_emoji}, ensure_ascii=False)
        try:
            await self._require_client().command(
                f"/_reaction {chat_id} {item_id} {'on' if on else 'off'} {reaction}"
            )
        except Exception as exc:
            self.logger.debug("SimpleX reaction failed: {}", exc)
            return False
        return True

    async def _member_sender_id(self, member: dict[str, Any]) -> str | None:
        contact_id = member.get("memberContactId")
        if isinstance(contact_id, int):
            response = await self._require_client().command(f"/_contacts {self._user_id}")
            for value in cast(list[object], response.get("contacts") or []):
                contact = _record(value)
                if contact.get("contactId") == contact_id:
                    return _contact_sender_id(contact)
        group_id, member_id = member.get("groupId"), member.get("memberId")
        return f"member:{group_id}:{member_id}" if group_id and member_id else None

    def _require_client(self) -> SimplexClient:
        if self._client is None:
            raise ChannelNotReadyError("simplex-chat is not connected")
        return self._client

    async def send(self, msg: OutboundMessage) -> None:
        if isinstance(msg.event, ContextCompactionEvent) and not (
            msg.event.notify or self.show_compaction_notices
        ):
            return
        client = self._require_client()
        if msg.chat_id[:1] not in ("@", "#") or not msg.chat_id[1:].isdigit():
            raise DeliveryRejectedError("invalid SimpleX chat ID")
        if not isinstance(msg.event, ProgressEvent):
            await self._clear_reaction(msg.chat_id, msg.metadata)
        text = msg.content.strip()
        payloads = [(_text(chunk), None) for chunk in split_text(text)] if text else []
        payloads += [await _media_payload(path) for path in msg.media]
        await self._send_payloads(client, msg.chat_id, payloads, quote=self._quote_id(msg.metadata))

    def _quote_id(self, metadata: dict[str, Any]) -> int | None:
        item_id = str(metadata.get("message_id") or "")
        return int(item_id) if self.config.reply_to_message and item_id.isdigit() else None

    async def _send_payloads(
        self, client: SimplexClient, chat_id: str, payloads: list[tuple[dict[str, Any], str | None]],
        *, quote: int | None = None, started: bool = False,
    ) -> None:
        for content, file in payloads:
            try:
                await self._post(client, chat_id, content, file=file, quote=None if started else quote)
            except ChannelNotReadyError as exc:
                if started:
                    raise ConnectionError("simplex-chat disconnected during a multi-part reply") from exc
                raise
            started = True

    async def _post(
        self, client: SimplexClient, chat_id: str, content: dict[str, Any],
        *, file: str | None = None, quote: int | None = None, live: bool = False,
    ) -> int | None:
        message: dict[str, Any] = {"msgContent": content, "mentions": {}}
        if file is not None:
            message["fileSource"] = {"filePath": file}
        if quote is not None:
            message["quotedItemId"] = quote
        try:
            response = await client.command(
                f"/_send {chat_id}{' live=on' if live else ''} json {json.dumps([message], ensure_ascii=False)}"
            )
        except SimplexCommandError as exc:
            if quote is not None:
                return await self._post(client, chat_id, content, file=file, live=live)
            if file is None:
                raise DeliveryRejectedError(str(exc)) from exc
            self.logger.warning("Could not send a SimpleX file: {}", exc)
            return await self._post(client, chat_id, _text(f"[{Path(file).name} could not be sent]"))
        items = cast(list[object], response.get("chatItems") or [None])
        return _record(_record(_record(items[0]).get("chatItem")).get("meta")).get("itemId")

    async def _update(
        self, client: SimplexClient, chat_id: str, item_id: int, text: str, *, live: bool,
    ) -> None:
        message = json.dumps({"msgContent": _text(text), "mentions": {}}, ensure_ascii=False)
        await client.command(f"/_update item {chat_id} {item_id}{' live=on' if live else ''} json {message}")

    async def send_delta(
        self,
        chat_id: str,
        delta: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
        stream_end: bool = False,
        resuming: bool = False,
        merge_next: bool = False,
    ) -> None:
        stream = self._streams.get(chat_id)
        if stream is None or stream.id != stream_id:
            stream = self._streams[chat_id] = _Stream(stream_id)
        previous = stream.text
        stream.text += delta
        if not stream_end or merge_next:
            await self._show_stream(chat_id, stream, metadata or {})
            return
        try:
            await self._finish_stream(chat_id, stream, metadata or {})
        except ChannelNotReadyError:
            # The manager sends this delta again.
            stream.text = previous
            raise
        except Exception:
            self._streams.pop(chat_id, None)
            raise
        self._streams.pop(chat_id, None)
        if not resuming:
            await self._clear_reaction(chat_id, metadata or {})

    async def _show_stream(self, chat_id: str, stream: _Stream, metadata: dict[str, Any]) -> None:
        text = split_text(stream.text.strip())[0]
        now = time.monotonic()
        if not text or text == stream.shown or (stream.shown and now - stream.shown_at < _STREAM_INTERVAL_S):
            return
        if stream.shown and stream.item_id is None:
            return
        try:
            client = self._require_client()
            if stream.item_id is None:
                stream.item_id = await self._post(
                    client, chat_id, _text(text), quote=self._quote_id(metadata), live=True,
                )
            else:
                await self._update(client, chat_id, stream.item_id, text, live=True)
        except Exception as exc:
            self.logger.debug("SimpleX live update failed, the final message will have the full text: {}", exc)
        stream.shown, stream.shown_at = text, now

    async def _finish_stream(self, chat_id: str, stream: _Stream, metadata: dict[str, Any]) -> None:
        text = stream.text.strip()
        if not text:
            return
        client = self._require_client()
        chunks = split_text(text)
        updated = False
        if stream.item_id is not None:
            try:
                await self._update(client, chat_id, stream.item_id, chunks[0], live=False)
                updated = True
            except SimplexCommandError as exc:
                self.logger.warning("Could not finish a SimpleX live message, sending it again: {}", exc)
            except (ConnectionError, TimeoutError) as exc:
                # Repeating an update cannot duplicate a message.
                raise ChannelNotReadyError("simplex-chat did not confirm the update") from exc
        await self._send_payloads(
            client, chat_id, [(_text(chunk), None) for chunk in chunks[updated:]],
            quote=self._quote_id(metadata), started=updated,
        )

    def should_retry_send_error(self, error: Exception) -> bool:
        # After a timeout or disconnect the message may already be delivered; a retry could repeat it.
        return isinstance(error, ChannelNotReadyError)

    async def login(self, force: bool = False) -> bool:
        try:
            async with SimplexClient.open(self.config.ws_url) as client:
                link = await self._create_link(client, force=force)
        except OSError as exc:
            self.logger.error(
                "Cannot reach simplex-chat at {}: {}. Start simplex-chat with `-p` set to that port.",
                self.config.endpoint, exc,
            )
            return False
        except Exception as exc:
            self.logger.error("Could not create a SimpleX link: {}", exc)
            return False
        self._print_link(link)
        return True

    async def _create_link(self, client: SimplexClient, *, force: bool) -> str:
        user_id = await self._identify(client)
        if self.config.link_type == "one-time":
            links = _record((await client.command(f"/_connect {user_id}")).get("connLinkInvitation"))
        else:
            links = await self._address_links(client, user_id, replace=force)
        link = links.get("connShortLink") or links.get("connFullLink")
        if not isinstance(link, str):
            raise RuntimeError("simplex-chat returned no link")
        return link

    @staticmethod
    async def _address_links(client: SimplexClient, user_id: int, *, replace: bool) -> dict[str, Any]:
        try:
            existing = await client.command(f"/_show_address {user_id}")
        except SimplexCommandError as exc:
            if "userContactLinkNotFound" not in exc.kinds:
                raise
        else:
            if not replace:
                return _record(_record(existing.get("contactLink")).get("connLinkContact"))
            await client.command(f"/_delete_address {user_id}")
        return _record((await client.command(f"/_address {user_id}")).get("connLinkContact"))

    def _print_link(self, link: str) -> None:
        import qrcode

        kind = "one-time link (for one person)" if self.config.link_type == "one-time" else "address"
        print(f"SimpleX {kind}:\n{link}\n")
        code = qrcode.QRCode(border=1)
        code.add_data(link)
        code.print_ascii(invert=True)
        print("Open it in SimpleX Chat, then send a message to get a pairing code.")
