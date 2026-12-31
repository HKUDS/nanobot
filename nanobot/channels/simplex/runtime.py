from __future__ import annotations

import asyncio
import base64
import json
import stat
import time
from contextlib import suppress
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlsplit
from uuid import uuid4

from PIL import Image, ImageOps
from pydantic import Field, model_validator

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, TurnEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.channels.base import BaseChannel
from nanobot.channels.simplex.client import SimplexClient, SimplexCommandError
from nanobot.config.paths import get_media_dir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.security.network import is_loopback_host
from nanobot.utils.helpers import safe_filename, split_message, truncate_text

# simplex-chat rejects messages above about 15.6 KB of encoded JSON.
_MAX_TEXT_BYTES = 15_000
_RETRY_DELAYS_S = (1, 5, 10, 30)
_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
_MAX_PREVIEW_CHARS = 12_000
_MAX_REPLY_CONTEXT_CHARS = 4000
# Every live update is a separate message to each recipient.
_STREAM_EDIT_INTERVAL_S = 2.0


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
class _StreamBuf:
    stream_id: str | None
    text: str = ""
    item_id: int | None = None
    last_edit: float | None = None


def split_text(text: str) -> list[str]:
    size = len(json.dumps(text, ensure_ascii=False).encode("utf-8"))
    if size <= _MAX_TEXT_BYTES:
        return [text]
    parts = split_message(text, max(1, len(text) * _MAX_TEXT_BYTES // size))
    return [chunk for part in parts for chunk in split_text(part)]


def _text_message(text: str) -> dict[str, Any]:
    return {"msgContent": {"type": "text", "text": text}, "mentions": {}}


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


def _reply_context(item: dict[str, Any]) -> str:
    quoted = _record(item.get("quotedItem"))
    text = truncate_text(str(_record(quoted.get("content")).get("text") or ""), _MAX_REPLY_CONTEXT_CHARS)
    if not text:
        return ""
    from_bot = _record(quoted.get("chatDir")).get("type") in ("directSnd", "groupSnd")
    return f"[Reply to bot: {text}]" if from_bot else f"[Reply to: {text}]"


def _image_preview(path: str) -> str | None:
    # An image without a usable preview is still sent, as a file.
    with suppress(Exception), Image.open(path, formats=("JPEG", "PNG", "GIF", "WEBP")) as source:
        image = ImageOps.exif_transpose(source).convert("RGB")
        for size in (256, 160, 96, 48):
            image.thumbnail((size, size))
            output = BytesIO()
            image.save(output, "JPEG", quality=60)
            preview = f"data:image/jpg;base64,{base64.b64encode(output.getvalue()).decode()}"
            if len(preview) <= _MAX_PREVIEW_CHARS:
                return preview
    return None


async def _media_message(path: str) -> dict[str, Any]:
    if path.startswith(("http://", "https://")):
        return _text_message(path)
    preview = await asyncio.to_thread(_image_preview, path)
    content = {"type": "image", "text": "", "image": preview} if preview else {"type": "file", "text": ""}
    return {"msgContent": content, "mentions": {}, "fileSource": {"filePath": path}}


def _addresses_bot(chat: dict[str, Any], item: dict[str, Any]) -> bool:
    quoted = _record(_record(item.get("quotedItem")).get("chatDir"))
    if _record(item.get("meta")).get("userMention") or quoted.get("type") == "groupSnd":
        return True
    # userMention is only set when the sender picked the name from the app's list instead of typing it.
    membership = _record(_record(chat.get("groupInfo")).get("membership"))
    name = str(_record(membership.get("memberProfile")).get("displayName")).casefold()
    formats = [_record(_record(part).get("format")) for part in cast(list[object], item.get("formattedText") or [])]
    return any(part.get("type") == "mention" and str(part.get("memberName")).casefold() == name for part in formats)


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
        self._stream_bufs: dict[str, _StreamBuf] = {}
        self._tool_hints: dict[str, list[str]] = {}

    async def start(self) -> None:
        self._running = True
        unsubscribe = self.bus.subscribe(self._on_turn_completed, TurnCompleted)
        try:
            await self._keep_connected()
        finally:
            unsubscribe()

    async def _keep_connected(self) -> None:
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

    async def _on_turn_completed(self, event: TurnCompleted) -> None:
        ctx = event.context
        if ctx.channel == self.name:
            await self.bus.publish_event(
                TurnEndEvent(), channel=self.name, chat_id=ctx.chat_id, metadata=ctx.metadata,
            )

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
        # simplex-chat reports events for every profile in its database.
        if _record(event.get("user")).get("userId", self._user_id) != self._user_id:
            return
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
        elif event_type in ("rcvFileComplete", "rcvFileError", "rcvFileSndCancelled"):
            await self._on_item(_record(event.get("chatItem") or event.get("chatItem_")), download_ended=True)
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
        self, entry: dict[str, Any], *, updated: bool = False, download_ended: bool = False,
    ) -> None:
        chat, item = _record(entry.get("chatInfo")), _record(entry.get("chatItem"))
        meta, content = _record(item.get("meta")), _record(item.get("content"))
        chat_id, item_id = _chat_ref(chat), meta.get("itemId")
        if content.get("type") != "rcvMsgContent" or chat_id is None:
            return

        # A live message is resent as updates while its author types; only the last one is complete.
        key = (chat_id, item_id)
        if meta.get("itemLive"):
            self._live_items.add(key)
            return
        if updated and key not in self._live_items:
            return
        self._live_items.discard(key)

        msg_content, file = _record(content.get("msgContent")), _record(item.get("file"))
        text = str(msg_content.get("text") or "").strip()
        is_group = chat_id.startswith("#")
        if not (text or file) or (
            is_group and self.config.group_policy == "mention" and not _addresses_bot(chat, item)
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

        allowed = self.is_allowed(sender_id)
        if download_ended and not allowed:
            return
        marker, media = "", []
        if allowed and file:
            kind = msg_content.get("type")
            kind = kind if kind in ("image", "video", "voice") else "file"
            if int(file.get("fileSize") or 0) > _MAX_ATTACHMENT_BYTES:
                if download_ended:
                    # The original offer already reported this file as too large.
                    return
                marker = f"[{kind}: {file.get('fileName')} - too large]"
            elif download_ended:
                marker, media = await self._received_file(kind, file)
            elif failure := await self._start_download(file):
                marker = f"[{kind}: {file.get('fileName')} - {failure}]"
            else:
                # simplex-chat repeats the whole item once the download ends, even after a restart.
                return
        if allowed:
            await self._set_reaction(chat_id, str(item_id), on=True)
        await self._handle_message(
            sender_id=sender_id,
            chat_id=chat_id,
            session_key=None if is_group else f"{self.name}:{sender_id}",
            content="\n".join(part for part in (_reply_context(item), text, marker) if part),
            media=media,
            metadata={"message_id": str(item_id), "is_group": is_group},
            is_dm=not is_group,
        )

    async def _start_download(self, file: dict[str, Any]) -> str | None:
        name = safe_filename(str(file.get("fileName") or "attachment"))
        name = name.encode()[-200:].decode(errors="ignore")
        path = get_media_dir("simplex") / f"{uuid4().hex[:12]}_{name}"
        try:
            response = await self._require_client().command(f"/freceive {file.get('fileId')} encrypt=off {path}")
        except (SimplexCommandError, ChannelNotReadyError, OSError) as exc:
            # simplex-chat started with --auto-accept-files is already downloading it.
            if isinstance(exc, SimplexCommandError) and "fileAlreadyReceiving" in exc.kinds:
                return None
            self.logger.warning("Could not download a SimpleX file: {}", exc)
            return "download failed"
        return None if response.get("type") == "rcvFileAccepted" else "download failed"

    async def _received_file(self, kind: str, file: dict[str, Any]) -> tuple[str, list[str]]:
        path = str(_record(file.get("fileSource")).get("filePath") or "")
        try:
            info = Path(path).stat() if _record(file.get("fileStatus")).get("type") == "rcvComplete" else None
        except OSError:
            info = None
        if info is None or not stat.S_ISREG(info.st_mode):
            return f"[{kind}: {file.get('fileName')} - download failed]", []
        if info.st_size > _MAX_ATTACHMENT_BYTES:
            return f"[{kind}: {file.get('fileName')} - too large]", []
        if kind == "voice" and (transcription := await self.transcribe_audio(path)):
            return f"[transcription: {transcription}]", [path]
        return f"[{kind}: {path}]", [path]

    async def _set_reaction(self, chat_id: str, item_id: str, *, on: bool) -> None:
        key = (chat_id, item_id)
        if not self.config.react_emoji or on == (key in self._reactions):
            return
        reaction = json.dumps({"type": "emoji", "emoji": self.config.react_emoji}, ensure_ascii=False)
        try:
            await self._require_client().command(
                f"/_reaction {chat_id} {item_id} {'on' if on else 'off'} {reaction}"
            )
        except Exception as exc:
            self.logger.debug("SimpleX reaction failed: {}", exc)
            return
        self._reactions ^= {key}

    async def _member_sender_id(self, member: dict[str, Any]) -> str | None:
        contact_id = member.get("memberContactId")
        if isinstance(contact_id, int):
            # A deleted contact is still a group member.
            with suppress(SimplexCommandError):
                response = await self._require_client().command(f"/_info @{contact_id}")
                return _contact_sender_id(_record(response.get("contact")))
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
        self._require_client()
        if msg.chat_id[:1] not in ("@", "#") or not msg.chat_id[1:].isdigit():
            raise DeliveryRejectedError("invalid SimpleX chat ID")
        progress = msg.event if isinstance(msg.event, ProgressEvent) else None
        if progress is None:
            await self._set_reaction(msg.chat_id, str(msg.metadata.get("message_id")), on=False)
        text = msg.content.strip()
        if progress and progress.tool_hint and not msg.media:
            if text:
                self._tool_hints.setdefault(msg.chat_id, []).append(text)
            return
        # Empty progress events arrive between tool calls and must not split the group.
        if progress is None or text or msg.media:
            await self._flush_tool_hints(msg.chat_id)
        messages = [_text_message(chunk) for chunk in split_text(text)] if text else []
        messages += [await _media_message(path) for path in msg.media]
        await self._send_messages(msg.chat_id, messages, msg.metadata)

    async def _flush_tool_hints(self, chat_id: str) -> None:
        if not (hints := self._tool_hints.pop(chat_id, None)):
            return
        try:
            await self._send_messages(chat_id, [_text_message(chunk) for chunk in split_text("\n".join(hints))], {})
        except Exception as exc:
            # Losing the hints must not stop the reply that follows them.
            self.logger.warning("Could not send SimpleX tool hints: {}", exc)

    async def _send_messages(
        self, chat_id: str, messages: list[dict[str, Any]], metadata: dict[str, Any], *, started: bool = False,
    ) -> None:
        for message in messages:
            try:
                await self._post(chat_id, message if started else self._with_quote(message, metadata))
            except ChannelNotReadyError as exc:
                if started:
                    raise ConnectionError("simplex-chat disconnected during a multi-part reply") from exc
                raise
            started = True

    def _with_quote(self, message: dict[str, Any], metadata: dict[str, Any]) -> dict[str, Any]:
        item_id = str(metadata.get("message_id") or "")
        if not self.config.reply_to_message or not item_id.isdigit():
            return message
        return {**message, "quotedItemId": int(item_id)}

    async def _post(self, chat_id: str, message: dict[str, Any], *, live: bool = False) -> int | None:
        try:
            response = await self._require_client().command(
                f"/_send {chat_id}{' live=on' if live else ''} json {json.dumps([message], ensure_ascii=False)}"
            )
        except SimplexCommandError as exc:
            if "quotedItemId" in message:
                # The quoted message may be deleted.
                unquoted = {key: value for key, value in message.items() if key != "quotedItemId"}
                return await self._post(chat_id, unquoted, live=live)
            if "fileSource" not in message:
                raise DeliveryRejectedError(str(exc)) from exc
            self.logger.warning("Could not send a SimpleX file: {}", exc)
            name = Path(message["fileSource"]["filePath"]).name
            return await self._post(chat_id, _text_message(f"[attachment: {name} - send failed]"))
        items = cast(list[object], response.get("chatItems") or [None])
        return _record(_record(_record(items[0]).get("chatItem")).get("meta")).get("itemId")

    async def _edit(self, chat_id: str, item_id: int, text: str, *, live: bool = False) -> None:
        await self._require_client().command(
            f"/_update item {chat_id} {item_id}{' live=on' if live else ''} "
            f"json {json.dumps(_text_message(text), ensure_ascii=False)}"
        )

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
        metadata = metadata or {}
        if delta.strip() or (stream_end and not resuming and not merge_next):
            await self._flush_tool_hints(chat_id)
        buf = self._stream_bufs.get(chat_id)
        if buf is None or buf.stream_id != stream_id:
            buf = self._stream_bufs[chat_id] = _StreamBuf(stream_id)
        if not stream_end or merge_next:
            buf.text += delta
            await self._show_stream(chat_id, buf, metadata)
            return
        # The manager repeats this call if it fails, so the buffer must not include the delta yet.
        await self._finish_stream(chat_id, buf, (buf.text + delta).strip(), metadata)
        self._stream_bufs.pop(chat_id, None)
        if not resuming:
            await self._set_reaction(chat_id, str(metadata.get("message_id")), on=False)

    async def _show_stream(self, chat_id: str, buf: _StreamBuf, metadata: dict[str, Any]) -> None:
        text = split_text(buf.text.strip())[0]
        now = time.monotonic()
        if not text:
            return
        if buf.last_edit is not None and (
            buf.item_id is None or now - buf.last_edit < _STREAM_EDIT_INTERVAL_S
        ):
            return
        buf.last_edit = now
        try:
            if buf.item_id is None:
                message = self._with_quote(_text_message(text), metadata)
                buf.item_id = await self._post(chat_id, message, live=True)
            else:
                await self._edit(chat_id, buf.item_id, text, live=True)
        except Exception as exc:
            self.logger.debug("SimpleX live update failed, the final message will have the full text: {}", exc)

    async def _finish_stream(
        self, chat_id: str, buf: _StreamBuf, text: str, metadata: dict[str, Any],
    ) -> None:
        if not text:
            return
        chunks = split_text(text)
        edited = False
        if buf.item_id is not None:
            try:
                await self._edit(chat_id, buf.item_id, chunks[0])
                edited = True
            except SimplexCommandError as exc:
                self.logger.warning("Could not finish a SimpleX live message, sending it again: {}", exc)
            except (ConnectionError, TimeoutError) as exc:
                # Repeating an edit cannot duplicate a message.
                raise ChannelNotReadyError("simplex-chat did not confirm the edit") from exc
        messages = [_text_message(chunk) for chunk in chunks[edited:]]
        await self._send_messages(chat_id, messages, metadata, started=edited)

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
