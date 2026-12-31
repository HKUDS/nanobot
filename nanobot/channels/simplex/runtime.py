from __future__ import annotations

import asyncio
import json
from typing import Any, Literal, cast
from urllib.parse import urlsplit

from pydantic import Field, model_validator

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.simplex.client import SimplexClient, SimplexCommandError
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.security.network import is_loopback_host
from nanobot.utils.helpers import split_message

# simplex-chat rejects messages above about 15.6 KB of encoded JSON.
_MAX_TEXT_BYTES = 15_000
_RETRY_DELAYS_S = (1, 5, 10, 30)


class SimplexConfig(Base):
    enabled: bool = False
    ws_url: str = "ws://127.0.0.1:5225"
    allow_insecure_remote_ws: bool = False
    link_type: Literal["one-time", "address"] = "one-time"
    allow_from: list[str] = Field(default_factory=list)
    group_policy: Literal["mention", "open"] = "mention"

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


def split_text(text: str) -> list[str]:
    size = len(json.dumps(text, ensure_ascii=False).encode("utf-8"))
    if size <= _MAX_TEXT_BYTES:
        return [text]
    parts = split_message(text, max(1, len(text) * _MAX_TEXT_BYTES // size))
    return [chunk for part in parts for chunk in split_text(part)]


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


def _item_text(item: dict[str, Any]) -> str:
    text = str(_record(_record(item.get("content")).get("msgContent")).get("text") or "")
    if file_name := _record(item.get("file")).get("fileName"):
        text = f"{text}\n[Attachment not received: {file_name}. This channel only supports text.]"
    return text.strip()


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

    async def _on_item(self, entry: dict[str, Any], *, updated: bool = False) -> None:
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

        text = _item_text(item)
        is_group = chat_id.startswith("#")
        if not text or (is_group and self.config.group_policy == "mention" and not _addresses_bot(item)):
            return
        if is_group:
            member = _record(_record(item.get("chatDir")).get("groupMember"))
            sender_id = await self._member_sender_id(member)
            text = f"{member.get('localDisplayName') or 'member'}: {text}"
        else:
            sender_id = _contact_sender_id(_record(chat.get("contact")))
        if sender_id is None:
            self.logger.warning("Ignored a SimpleX message without a stable sender ID in {}", chat_id)
            return
        await self._handle_message(
            sender_id=sender_id,
            chat_id=chat_id,
            content=text,
            metadata={"message_id": str(item_id), "is_group": is_group},
            is_dm=not is_group,
        )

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
        text = msg.content.strip()
        if msg.media:
            self.logger.warning("SimpleX attachments are not supported yet; sending text only")
            text = f"{text}\n\n[{len(msg.media)} attachment(s) could not be sent on SimpleX]".strip()
        if not text:
            return
        for index, chunk in enumerate(split_text(text)):
            message = {"msgContent": {"type": "text", "text": chunk}, "mentions": {}}
            try:
                await client.command(f"/_send {msg.chat_id} json {json.dumps([message], ensure_ascii=False)}")
            except SimplexCommandError as exc:
                raise DeliveryRejectedError(str(exc)) from exc
            except ChannelNotReadyError as exc:
                if index:
                    raise ConnectionError("simplex-chat disconnected during a multi-part reply") from exc
                raise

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
