import asyncio
import html
import imaplib
import mimetypes
import re
import smtplib
import ssl
from contextlib import suppress
from dataclasses import dataclass
from email import policy
from email.errors import UndecodableBytesDefect
from email.header import decode_header, make_header
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import getaddresses, parseaddr
from fnmatch import fnmatch
from pathlib import Path
from typing import Any, Literal, cast

from loguru import logger
from pydantic import Field, field_validator

from nanobot.bus.delivery import DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.config.paths import get_media_dir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.utils.helpers import safe_filename


class EmailConfig(Base):
    """Email channel configuration (IMAP inbound + SMTP outbound)."""
    enabled: bool = False
    consent_granted: bool = False
    imap_host: str = ""
    imap_port: int = 993
    imap_username: str = ""
    imap_password: str = ""
    imap_mailbox: str = "INBOX"
    imap_use_ssl: bool = True
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_username: str = ""
    smtp_password: str = ""
    smtp_use_tls: bool = True
    smtp_use_ssl: bool = False
    from_address: str = ""
    auto_reply_enabled: bool = True
    poll_interval_seconds: int = 30
    mark_seen: bool = True
    post_action: Literal["delete", "move"] | None = None
    post_action_move_mailbox: str | None = None
    post_action_expunge: bool = False
    post_action_ignore_skipped: bool = True
    max_body_chars: int = 12000
    subject_prefix: str = "Re: "
    allow_from: list[str] = Field(default_factory=list)
    verify_dkim: bool = True
    verify_spf: bool = True
    trusted_authserv_ids: list[str] = Field(default_factory=list)

    @field_validator("trusted_authserv_ids")
    @classmethod
    def validate_trusted_authserv_ids(cls, values: list[str]) -> list[str]:
        normalized: list[str] = []
        for value in values:
            authserv_id = value.strip().casefold().rstrip(".")
            if not authserv_id or re.fullmatch(r"[a-z0-9][a-z0-9._:-]*", authserv_id) is None:
                raise ValueError(f"invalid trusted Authentication-Results authserv-id: {value!r}")
            if authserv_id not in normalized:
                normalized.append(authserv_id)
        return normalized
    allowed_attachment_types: list[str] = Field(default_factory=list)
    max_attachment_size: int = 2_000_000
    max_attachments_per_email: int = 5

@dataclass
class _ServerFeatures:
    move: bool
    uidplus: bool
    uid_store: bool | None = None

@dataclass(frozen=True, slots=True)
class _AuthenticationResult:
    method: str
    result: str
    properties: tuple[tuple[str, str], ...]

class EmailChannel(BaseChannel):
    name = "email"
    display_name = "Email"
    send_progress = False
    send_tool_hints = False
    _IMAP_RECONNECT_MARKERS = ("disconnected for inactivity", "eof occurred in violation of protocol",
        "socket error", "connection reset", "broken pipe", "bye")
    _IMAP_MISSING_MAILBOX_MARKERS = ("mailbox doesn't exist", "select failed", "no such mailbox",
        "can't open mailbox", "does not exist")

    @classmethod
    def default_config(cls) -> dict[str, Any]: return EmailConfig().model_dump(by_alias=True)

    def progress_transport_defaults(self) -> tuple[bool, bool]: return False, False

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = EmailConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: EmailConfig = config
        self._self_addresses = {a for c in (config.from_address, config.smtp_username, config.imap_username)
            if (a := self._normalize_address(c))}
        self._last_subject_by_chat: dict[str, str] = {}
        self._last_message_id_by_chat: dict[str, str] = {}
        self._processed_uids: set[str] = set()
        self._uidvalidity: bytes | None = None
        self._pending_seen: set[str] = set()
        self._deferred_post_actions: set[str] = set()
        self._MAX_PROCESSED_UIDS = 100000

    @staticmethod
    async def _imap_thread(func: Any, *args: Any) -> Any:
        task = asyncio.create_task(asyncio.to_thread(func, *args))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError as cancellation:
            while not task.done():
                try:
                    await asyncio.shield(task)
                except asyncio.CancelledError:
                    continue
                except BaseException:
                    break
            try:
                task.result()
            except asyncio.CancelledError:
                pass
            except BaseException as exc:
                raise cancellation from exc
            raise

    async def start(self) -> None:
        if not self.config.consent_granted:
            self.logger.warning("Email channel disabled: consent_granted is false. "
                "Set channels.email.consentGranted=true after explicit user permission.")
            return
        if not self._validate_config():
            return
        self._running = True
        if not self.config.verify_dkim and not self.config.verify_spf:
            self.logger.warning("DKIM and SPF verification are both DISABLED. "
                "Emails with spoofed From headers will be accepted. "
                "Set verify_dkim=true and verify_spf=true for anti-spoofing protection.")
        self.logger.info("Starting Email channel (IMAP polling mode)...")
        poll_seconds = max(5, int(self.config.poll_interval_seconds))
        while self._running:
            try:
                for uid in sorted(self._pending_seen):
                    try:
                        await self._imap_thread(self._mark_seen_batch, [uid])
                    except Exception:
                        self.logger.exception("Error retrying seen acknowledgement for UID {}", uid)
                    else:
                        self._pending_seen.discard(uid)
                # MOVE/COPY may succeed before the connection drops. Retrying can duplicate mail.
                if ready := self._deferred_post_actions - self._pending_seen:
                    self._deferred_post_actions.difference_update(ready)
                    await self._imap_thread(self._apply_post_actions_batch, sorted(ready))
                inbound_items, skipped_uids = await self._imap_thread(self._fetch_new_messages)
                should_apply_post_action = self.config.post_action in {"delete", "move"}
                delivered_uids: set[str] = set()
                for item in inbound_items:
                    sender = item["sender"]
                    self._last_subject_by_chat[sender] = item.get("subject", "")
                    if message_id := item.get("message_id", ""):
                        self._last_message_id_by_chat[sender] = message_id
                    try:
                        delivered = await self._handle_message(sender_id=sender, chat_id=sender,
                            content=item["content"], media=item.get("media") or None,
                            metadata=item.get("metadata", {}))
                    except Exception:
                        self.logger.exception("Error delivering email from {}", sender)
                        continue
                    if not delivered:
                        continue
                    metadata = item.get("metadata")
                    if uid := str((cast(dict[str, Any], metadata) if isinstance(metadata, dict) else {}).get("uid") or ""):
                        self._remember_processed_uid(uid)
                        delivered_uids.add(uid)
                        if self.config.mark_seen:
                            self._pending_seen.add(uid)
                        if should_apply_post_action:
                            self._deferred_post_actions.add(uid)
                if self.config.mark_seen and delivered_uids:
                    try:
                        await self._imap_thread(self._mark_seen_batch, sorted(delivered_uids))
                    except Exception:
                        self.logger.exception("Error marking delivered emails seen")
                    else:
                        self._pending_seen.difference_update(delivered_uids)
                if should_apply_post_action and not self.config.post_action_ignore_skipped:
                    self._deferred_post_actions.update(skipped_uids)
                if ready := self._deferred_post_actions - self._pending_seen:
                    self._deferred_post_actions.difference_update(ready)
                    await self._imap_thread(self._apply_post_actions_batch, sorted(ready))
            except Exception:
                self.logger.exception("Polling error")
            if not self._running:
                break
            await asyncio.sleep(poll_seconds)

    async def stop(self) -> None: self._running = False

    async def send(self, msg: OutboundMessage) -> None:
        if isinstance(msg.event, ContextCompactionEvent) and not (msg.event.notify or self.show_compaction_notices):
            return
        if not self.config.consent_granted:
            raise DeliveryRejectedError("Email consent_granted is false")
        if not self.config.smtp_host:
            raise DeliveryRejectedError("SMTP host not configured")
        if isinstance(msg.event, ProgressEvent):
            self.logger.debug("Skip progress message to {}", msg.chat_id)
            return
        if not (to_addr := msg.chat_id.strip()):
            raise DeliveryRejectedError("Missing email recipient address")
        if (to_addr in self._last_subject_by_chat and not self.config.auto_reply_enabled
            and not (msg.metadata or {}).get("force_send")):
            raise DeliveryRejectedError("Email auto_reply_enabled is false")
        base_subject = (self._last_subject_by_chat.get(to_addr, "nanobot reply") or "").strip() or "nanobot reply"
        subject = (base_subject if base_subject.lower().startswith("re:")
            else f"{self.config.subject_prefix or 'Re: '}{base_subject}")
        if msg.metadata and isinstance(ov := msg.metadata.get("subject"), str) and (ov := ov.strip()):
            subject = ov
        attachments: list[tuple[bytes, str, str, str]] = []
        failed_attachments: list[str] = []
        max_size = max(0, int(self.config.max_attachment_size))
        max_count = max(0, int(self.config.max_attachments_per_email))
        for media_path in msg.media or []:
            path = Path(media_path)
            filename = path.name or "attachment"
            if len(attachments) >= max_count:
                failed_attachments.append(f"[attachment: {filename} - too many attachments]")
                self.logger.warning("Attachment count limit reached, skipping: {}", media_path)
                continue
            if not path.is_file():
                failed_attachments.append(f"[attachment: {filename} - send failed]")
                self.logger.warning("Attachment not found, skipping: {}", media_path)
                continue
            try:
                size = path.stat().st_size
                if max_size <= 0 or size > max_size:
                    failed_attachments.append(f"[attachment: {filename} - too large]")
                    self.logger.warning("Attachment too large, skipping: {} ({} > {} bytes)", media_path, size, max_size)
                    continue
                maintype, subtype = (mimetypes.guess_type(str(path))[0] or "application/octet-stream").split("/", 1)
                attachments.append((path.read_bytes(), maintype, subtype, filename))
                self.logger.info("Attached file: {}", filename)
            except Exception:
                failed_attachments.append(f"[attachment: {filename} - send failed]")
                self.logger.exception("Failed to attach file {}", media_path)
        content = msg.content or ""
        if failed_attachments:
            fallback = "\n".join(failed_attachments)
            content = f"{content.rstrip()}\n\n{fallback}" if content.strip() else fallback
        email_msg = EmailMessage()
        email_msg["From"] = self.config.from_address or self.config.smtp_username or self.config.imap_username
        email_msg["To"] = to_addr
        email_msg["Subject"] = subject
        email_msg.set_content(content)
        for data, maintype, subtype, filename in attachments:
            email_msg.add_attachment(data, maintype=maintype, subtype=subtype, filename=filename)
        if in_reply_to := self._last_message_id_by_chat.get(to_addr):
            email_msg["In-Reply-To"] = in_reply_to
            email_msg["References"] = in_reply_to
        try:
            await asyncio.to_thread(self._smtp_send, email_msg)
        except Exception:
            self.logger.exception("Error sending to {}", to_addr)
            raise

    def _validate_config(self) -> bool:
        missing = [k for k in ("imap_host", "imap_username", "imap_password",
            "smtp_host", "smtp_username", "smtp_password") if not getattr(self.config, k)]
        if (self.config.verify_spf or self.config.verify_dkim) and not self.config.trusted_authserv_ids:
            missing.append("trusted_authserv_ids")
        if self.config.post_action == "move" and not (self.config.post_action_move_mailbox or "").strip():
            missing.append("post_action_move_mailbox")
        if missing:
            self.logger.error("Channel not configured, missing: {}", ", ".join(missing))
            return False
        return True

    def _smtp_send(self, msg: EmailMessage) -> None:
        smtp_cls = smtplib.SMTP_SSL if self.config.smtp_use_ssl else smtplib.SMTP
        with smtp_cls(self.config.smtp_host, self.config.smtp_port, timeout=30) as smtp:
            if not self.config.smtp_use_ssl and self.config.smtp_use_tls:
                smtp.starttls(context=ssl.create_default_context())
            smtp.login(self.config.smtp_username, self.config.smtp_password)
            smtp.send_message(msg)

    def _fetch_new_messages(self) -> tuple[list[dict[str, Any]], set[str]]:
        messages: list[dict[str, Any]] = []
        skipped_uids: set[str] = set()
        cycle_uids: set[str] = set()
        mailbox = self.config.imap_mailbox or "INBOX"
        for attempt in range(2):
            try:
                if (client := self._open_imap_client(mailbox=mailbox, missing_mailbox_ok=True)) is None:
                    return messages, skipped_uids
                try:
                    self._check_uidvalidity(client, establish=True, allow_epoch_switch=(attempt == 0))
                    status, data = client.uid("SEARCH", None, "UNSEEN")
                    if status != "OK" or not data or not data[0]:
                        return messages, skipped_uids
                    features: _ServerFeatures | None = None
                    for uid in (raw.decode("ascii", errors="ignore") for raw in data[0].split()):
                        if not uid or uid in cycle_uids or uid in self._processed_uids:
                            continue
                        status, fetched = client.uid("FETCH", uid, "(BODY.PEEK[HEADER])")
                        if status != "OK" or not fetched or (header_bytes := self._extract_message_bytes(fetched)) is None:
                            continue
                        parsed = BytesParser(policy=policy.default).parsebytes(header_bytes)
                        if not (sender := parseaddr(parsed.get("From", ""))[1].strip().lower()):
                            continue
                        if (norm := self._normalize_address(sender)) and norm in self._self_addresses:
                            self.logger.info("From {} ignored: matches bot-owned address", sender)
                            self._remember_processed_uid(uid, cycle_uids)
                            if self.config.mark_seen:
                                features = self._mark_seen_uid(client, uid, features)
                            skipped_uids.add(uid)
                            continue
                        spf_pass, dkim_pass = self._check_authentication_results(parsed, sender)
                        if self.config.verify_spf and not spf_pass:
                            self.logger.warning("From {} rejected: SPF verification failed "
                                "(no aligned 'spf=pass' from a trusted Authentication-Results header)", sender)
                            self._remember_processed_uid(uid, cycle_uids)
                            skipped_uids.add(uid)
                            continue
                        if self.config.verify_dkim and not dkim_pass:
                            self.logger.warning("From {} rejected: DKIM verification failed "
                                "(no aligned 'dkim=pass' from a trusted Authentication-Results header)", sender)
                            self._remember_processed_uid(uid, cycle_uids)
                            skipped_uids.add(uid)
                            continue
                        if not self.is_allowed(sender):
                            self._remember_processed_uid(uid, cycle_uids)
                            if self.config.mark_seen:
                                features = self._mark_seen_uid(client, uid, features)
                            skipped_uids.add(uid)
                            continue
                        status, full_fetched = client.uid("FETCH", uid, "(BODY.PEEK[])")
                        if status != "OK" or not full_fetched or (raw_bytes := self._extract_message_bytes(full_fetched)) is None:
                            continue
                        parsed = BytesParser(policy=policy.default).parsebytes(raw_bytes)
                        raw_subj = parsed.get("Subject", "")
                        try:
                            subject = str(make_header(decode_header(raw_subj))) if raw_subj else ""
                        except Exception:
                            subject = raw_subj
                        date_value, message_id = parsed.get("Date", ""), parsed.get("Message-ID", "").strip()
                        body = (self._extract_text_body(parsed) or "(empty email body)")[:self.config.max_body_chars]
                        content = f"[EMAIL-CONTEXT] Email received.\nFrom: {sender}\nSubject: {subject}\nDate: {date_value}\n\n{body}"
                        attachment_paths: list[str] = []
                        if self.config.allowed_attachment_types:
                            for p in self._extract_attachments(parsed, uid or "noid",
                                allowed_types=self.config.allowed_attachment_types,
                                max_size=self.config.max_attachment_size,
                                max_count=self.config.max_attachments_per_email):
                                attachment_paths.append(str(p))
                                content += f"\n[attachment: {p.name} — saved to {p}]"
                        messages.append({"sender": sender, "subject": subject, "message_id": message_id,
                            "content": content, "media": attachment_paths, "metadata": {"message_id": message_id,
                            "subject": subject, "date": date_value, "sender_email": sender, "uid": uid}})
                        cycle_uids.add(uid)
                finally:
                    self._close_imap_client(client)
                return messages, skipped_uids
            except Exception as exc:
                if attempt == 1 or not any(m in str(exc).lower() for m in self._IMAP_RECONNECT_MARKERS):
                    raise
                self.logger.warning("IMAP connection went stale, retrying once: {}", exc)
        return messages, skipped_uids

    def _mark_seen_batch(self, uids: list[str]) -> None:
        if (client := self._open_imap_client(mailbox=self.config.imap_mailbox or "INBOX")) is None:
            raise RuntimeError("Cannot select mailbox to mark messages seen")
        try:
            self._check_uidvalidity(client)
            features: _ServerFeatures | None = None
            for uid in uids:
                features = self._mark_seen_uid(client, uid, features, require_success=True)
        finally:
            self._close_imap_client(client)

    def _mark_seen_uid(self, client: Any, uid: str, features: _ServerFeatures | None, *,
        require_success: bool = False) -> _ServerFeatures:
        features = features if features is not None else self._server_features(client)
        if not self._uid_store_flag(client, uid, "\\Seen", features) and require_success:
            raise RuntimeError(f"Could not mark UID {uid} seen")
        return features

    def _check_uidvalidity(self, client: Any, *, establish: bool = False, allow_epoch_switch: bool = False) -> None:
        _, values = client.response("UIDVALIDITY")
        value = values[0] if values else None
        if not isinstance(value, bytes) or not value.isdigit() or int(value) == 0:
            raise RuntimeError("IMAP UIDVALIDITY missing or invalid; refusing UID operations")
        if self._uidvalidity is None and establish:
            self._uidvalidity = value
        # After UIDVALIDITY changes, a pending UID can refer to a different message.
        if self._uidvalidity != value:
            if not (establish and allow_epoch_switch):
                raise RuntimeError("IMAP UIDVALIDITY changed or unknown; refusing UID operations")
            self._processed_uids.clear()
            self._pending_seen.clear()
            self._deferred_post_actions.clear()
            self._uidvalidity = value

    def _open_imap_client(self, mailbox: str, *, missing_mailbox_ok: bool = False) -> Any | None:
        imap_cls = imaplib.IMAP4_SSL if self.config.imap_use_ssl else imaplib.IMAP4
        client: Any = imap_cls(self.config.imap_host, self.config.imap_port)
        try:
            client.login(self.config.imap_username, self.config.imap_password)
            try:
                status, _ = client.select(mailbox)
            except Exception as exc:
                if missing_mailbox_ok and any(m in str(exc).lower() for m in self._IMAP_MISSING_MAILBOX_MARKERS):
                    self.logger.warning("Mailbox unavailable, skipping poll for {}: {}", mailbox, exc)
                    self._close_imap_client(client)
                    return None
                raise
            if status != "OK":
                self.logger.warning("Mailbox select returned {}, skipping poll for {}", status, mailbox)
                self._close_imap_client(client)
                return None
        except Exception:
            self._close_imap_client(client)
            raise
        return client

    @staticmethod
    def _close_imap_client(client: Any) -> None:
        with suppress(Exception):
            client.logout()

    @staticmethod
    def _normalize_address(value: str) -> str:
        if not (raw := (value or "").strip()):
            return ""
        return parsed if (parsed := parseaddr(raw)[1].strip().lower()) else (raw.lower() if "@" in raw else "")

    def _remember_processed_uid(self, uid: str, cycle_uids: set[str] | None = None) -> None:
        if cycle_uids is not None:
            cycle_uids.add(uid)
        self._processed_uids.add(uid)
        if len(self._processed_uids) > self._MAX_PROCESSED_UIDS:
            self._processed_uids = set(list(self._processed_uids)[len(self._processed_uids) // 2:])

    def _apply_post_actions_batch(self, post_actions_uids: list[str]) -> None:
        if self.config.post_action not in {"delete", "move"} or not post_actions_uids:
            return
        if (client := self._open_imap_client(mailbox=self.config.imap_mailbox or "INBOX")) is None:
            return
        try:
            self._check_uidvalidity(client)
            features = self._server_features(client)
            action = self.config.post_action
            target = (self.config.post_action_move_mailbox or "").strip()
            for uid in post_actions_uids:
                if not uid:
                    continue
                if action == "move":
                    if features.move:
                        if client.uid("MOVE", uid, target)[0] != "OK":
                            self.logger.warning("Post-action move failed (UID MOVE) for UID {} to mailbox {}", uid, target)
                        continue
                    if client.uid("COPY", uid, target)[0] != "OK":
                        self.logger.warning("Post-action move failed (UID COPY) for UID {} to mailbox {}", uid, target)
                        continue
                if self._uid_store_flag(client, uid, "\\Deleted", features):
                    self._uid_expunge_or_fallback(client, uid, features)
        finally:
            self._close_imap_client(client)

    @staticmethod
    def _server_features(client: Any) -> _ServerFeatures:
        caps: set[str] = set()
        with suppress(Exception):
            status, data = client.capability()
            if status == "OK" and data:
                for raw in data:
                    if isinstance(raw, (bytes, bytearray)):
                        caps.update(raw.decode("utf-8", errors="ignore").upper().split())
                    elif isinstance(raw, str):
                        caps.update(raw.upper().split())
        return _ServerFeatures(move="MOVE" in caps, uidplus="UIDPLUS" in caps)

    def _uid_store_flag(self, client: Any, uid: str, flag: str, features: _ServerFeatures) -> bool:
        # Some servers reject UID STORE. Sequence numbers can change after an expunge.
        if features.uid_store is not False:
            if client.uid("STORE", uid, "+FLAGS", f"({flag})")[0] == "OK":
                features.uid_store = True
                return True
            features.uid_store = False
        status, data = client.search(None, "UID", uid)
        if status != "OK" or not data or not data[0]:
            self.logger.warning("Could not locate UID {} to set flag {}", uid, flag)
            return False
        if client.store(data[0].split()[0], "+FLAGS", flag)[0] != "OK":
            self.logger.warning("Failed to set flag {} on UID {}", flag, uid)
            return False
        return True

    def _uid_expunge_or_fallback(self, client: Any, uid: str, features: _ServerFeatures) -> None:
        if features.uidplus:
            if client.uid("EXPUNGE", uid)[0] == "OK":
                return
            self.logger.warning("UID EXPUNGE failed for UID {}, falling back to EXPUNGE", uid)
        # Plain EXPUNGE also removes unrelated messages already flagged \Deleted.
        if self.config.post_action_expunge:
            client.expunge()

    @staticmethod
    def _extract_message_bytes(fetched: list[Any]) -> bytes | None:
        return next((bytes(t[1]) for item in fetched if isinstance(item, tuple)
            and len(t := cast(tuple[Any, ...], item)) >= 2 and isinstance(t[1], (bytes, bytearray))), None)

    @classmethod
    def _extract_text_body(cls, msg: Any) -> str:
        def _decode(part: Any) -> Any:
            try:
                return part.get_content()
            except Exception:
                raw = part.get_payload(decode=True) or b""
                try:
                    return raw.decode(part.get_content_charset() or "utf-8", errors="replace")
                except LookupError:
                    return raw.decode("utf-8", errors="replace")
        if not msg.is_multipart():
            payload = _decode(msg)
            return "" if not isinstance(payload, str) else (
                cls._html_to_text(payload).strip() if msg.get_content_type() == "text/html" else payload.strip())
        plain_parts: list[str] = []
        html_parts: list[str] = []
        parts = [msg]
        while parts:
            part = parts.pop()
            if part.get_content_disposition() == "attachment":
                continue
            if part.is_multipart():
                parts.extend(reversed(part.get_payload()))
                continue
            if not isinstance(payload := _decode(part), str):
                continue
            if (ctype := part.get_content_type()) == "text/plain":
                plain_parts.append(payload)
            elif ctype == "text/html":
                html_parts.append(payload)
        if plain_parts:
            return "\n\n".join(plain_parts).strip()
        return cls._html_to_text("\n\n".join(html_parts)).strip() if html_parts else ""

    def _check_authentication_results(self, parsed_msg: Any, sender: str) -> tuple[bool, bool]:
        from_headers: list[Any] = parsed_msg.get_all("From") or []
        if (len(from_headers) != 1 or any(not isinstance(d,
            UndecodableBytesDefect) for d in from_headers[0].defects) or len(getaddresses([str(from_headers[0])])) != 1 or not (sender_domain := self._address_domain(sender)) or not (trusted_ids := set(self.config.trusted_authserv_ids))):
            return False, False
        # RFC 2047 decoding can turn display text into apparent Authentication-Results syntax.
        trusted_headers = [parsed[1] for name,
            raw in parsed_msg.raw_items() if name.casefold() == "authentication-results" and (parsed := self._parse_authentication_results_header(raw)) is not None and parsed[0] in trusted_ids]
        # A forged header naming the same receiver can survive alongside its genuine result.
        if len(trusted_headers) != 1:
            return False, False
        results = trusted_headers[0]
        return (self._has_aligned_result(results, method="spf", property_name="smtp.mailfrom", sender_domain=sender_domain),
            self._has_aligned_result(results, method="dkim", property_name="header.d", sender_domain=sender_domain))

    @classmethod
    def _parse_authentication_results_header(cls, value: str) -> tuple[str, tuple[_AuthenticationResult, ...]] | None:
        if not (parts := cls._split_authentication_results(value)) or not (tokens := parts[0].split()):
            return None
        authserv_id = tokens[0].strip('"').casefold().rstrip(".")
        if re.fullmatch(r"[a-z0-9][a-z0-9._:-]*", authserv_id) is None:
            return None
        no_results: tuple[str, tuple[_AuthenticationResult, ...]] = (authserv_id, ())
        if (len(parts) < 2
            or re.fullmatch(r'(?:"[a-zA-Z0-9][a-zA-Z0-9._:-]*"|[a-zA-Z0-9][a-zA-Z0-9._:-]*)(?:\s+1)?', parts[0]) is None):
            return no_results
        results: list[_AuthenticationResult] = []
        for part in parts[1:]:
            if not (assignments := cls._parse_auth_result_assignments(part)):
                return no_results
            method_key, result = assignments[0]
            method = method_key.casefold().partition("/")[0]
            if not method or "." in method or re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]*", result) is None:
                return no_results
            keys = [k.casefold() for k, _ in assignments[1:]]
            if len(keys) != len(set(keys)) or any("." not in k and k != "reason" for k in keys):
                return no_results
            props = tuple((k.casefold(), v) for k, v in assignments[1:] if "." in k)
            results.append(_AuthenticationResult(method=method, result=result.casefold(), properties=props))
        return authserv_id, tuple(results)

    @staticmethod
    def _split_authentication_results(value: str) -> list[str]:
        parts: list[str] = []
        current: list[str] = []
        in_quote, comment_depth, escaped = False, 0, False
        for ch in value:
            if escaped:
                if comment_depth == 0:
                    current.append(ch)
                escaped = False
            elif ch == "\\" and (in_quote or comment_depth > 0):
                if comment_depth == 0:
                    current.append(ch)
                escaped = True
            elif comment_depth > 0:
                comment_depth += (1 if ch == "(" else -1 if ch == ")" else 0)
            elif in_quote:
                current.append(ch)
                if ch == '"':
                    in_quote = False
            elif ch == '"':
                in_quote = True
                current.append(ch)
            elif ch == "(":
                comment_depth = 1
                current.append(" ")
            elif ch == ";":
                parts.append("".join(current).strip())
                current = []
            else:
                current.append(ch)
        return parts + ([""] if escaped or in_quote or comment_depth > 0 else ["".join(current).strip()])

    @staticmethod
    def _parse_auth_result_assignments(value: str) -> list[tuple[str, str]] | None:
        assignments: list[tuple[str, str]] = []
        i, n = 0, len(value)
        while i < n:
            while i < n and value[i].isspace():
                i += 1
            if i >= n:
                break
            if (m := re.match(r"([a-zA-Z][a-zA-Z0-9_-]*(?:\s*(?:\.\s*[a-zA-Z][a-zA-Z0-9_-]*|/\s*[0-9]+))?)\s*=", value[i:])) is None:
                return None
            key = re.sub(r"\s+", "", m.group(1))
            i += m.end()
            while i < n and value[i].isspace():
                i += 1
            if i >= n:
                return None
            if value[i] == '"':
                i += 1
                buf: list[str] = []
                escaped = False
                while i < n:
                    ch, i = value[i], i + 1
                    if escaped:
                        buf.append(ch)
                        escaped = False
                    elif ch == "\\":
                        escaped = True
                    elif ch == '"':
                        break
                    else:
                        buf.append(ch)
                else:
                    return None
                if escaped:
                    return None
                item_value = "".join(buf)
                # RFC 8601 permits a quoted local part followed by an unquoted @domain.
                if i < n and value[i] == "@" and key.casefold() in {"smtp.mailfrom", "header.i"}:
                    start = i
                    while i < n and not value[i].isspace():
                        i += 1
                    suffix = value[start:i]
                    if re.fullmatch(r"@[a-zA-Z0-9][a-zA-Z0-9.-]*", suffix) is None:
                        return None
                    item_value += suffix
                if i < n and not value[i].isspace():
                    return None
            else:
                start = i
                while i < n and not value[i].isspace():
                    i += 1
                item_value = value[start:i]
            if not item_value and key.casefold() != "reason":
                return None
            assignments.append((key, item_value))
        return assignments or None

    @classmethod
    def _has_aligned_result(cls, results: tuple[_AuthenticationResult, ...], *, method: str,
        property_name: str, sender_domain: str) -> bool:
        for res in results:
            if res.method != method or res.result != "pass":
                continue
            props = dict(res.properties)
            val = props.get(property_name, "")
            if method == "dkim":
                if property_name not in props:
                    val = props.get("header.i", "")
                    if "@" not in val:
                        continue
                elif any(c in val for c in "@<>"):
                    continue
            if (auth := cls._address_domain(val)) and sender_domain and (
                auth == sender_domain or auth.endswith(f".{sender_domain}") or sender_domain.endswith(f".{auth}")):
                return True
        return False

    @staticmethod
    def _address_domain(value: str) -> str:
        candidate = value.strip().strip("<>").rstrip(".")
        if "@" in candidate:
            candidate = candidate.rsplit("@", 1)[1]
        candidate = candidate.lower().rstrip(".")
        if not candidate or any(c.isspace() for c in candidate):
            return ""
        try:
            # Python's IDNA 2003 codec can collapse distinct domains, e.g. ß into ss.
            ascii_domain = candidate.encode("idna").decode("ascii")
            if not candidate.isascii() and ascii_domain.encode("ascii").decode("idna") != candidate:
                return ""
        except UnicodeError:
            return ""
        return "" if len(ascii_domain) > 253 or any(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", lb) is None for lb in ascii_domain.split(".")) else ascii_domain

    @classmethod
    def _extract_attachments(cls, msg: Any, uid: str, *, allowed_types: list[str], max_size: int,
        max_count: int) -> list[Path]:
        if not msg.is_multipart():
            return []
        saved: list[Path] = []
        saved_names: set[str] = set()
        media_dir = get_media_dir("email")
        for part in msg.walk():
            if len(saved) >= max_count:
                break
            if part.get_content_disposition() != "attachment":
                continue
            if not any(fnmatch(ctype := part.get_content_type(), pat) for pat in allowed_types):
                logger.debug("Attachment skipped (type {}): not in allowed list", ctype)
                continue
            if (payload := part.get_payload(decode=True)) is None:
                continue
            if len(payload) > max_size:
                logger.warning("Attachment skipped: size {} exceeds limit {}", len(payload), max_size)
                continue
            filename = Path(f"{uid}_{safe_filename(part.get_filename() or 'attachment') or 'attachment'}")
            dest, index = media_dir / filename, 1
            while dest.name.casefold() in saved_names:
                dest = media_dir / f"{filename.stem}_{index}{filename.suffix}"
                index += 1
            try:
                dest.write_bytes(payload)
                saved.append(dest)
                saved_names.add(dest.name.casefold())
                logger.info("Attachment saved: {}", dest)
            except Exception as exc:
                logger.warning("Failed to save attachment {}: {}", dest, exc)
        return saved

    @staticmethod
    def _html_to_text(raw_html: str) -> str:
        t = re.sub(r"<\s*(?:br\s*/?|/\s*p\s*)>", "\n", raw_html, flags=re.IGNORECASE)
        return html.unescape(re.sub(r"<[^>]+>", "", t))
