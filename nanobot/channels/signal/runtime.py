from __future__ import annotations

import asyncio
import json
import re
import shutil
import unicodedata
from collections import deque
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypedDict, cast

import httpx
from pydantic import Field, computed_field, field_validator

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.config.paths import get_media_dir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.pairing import is_approved
from nanobot.utils.helpers import safe_filename, split_message


@dataclass
class _Run:
    text: str
    styles: frozenset[str] = field(default_factory=frozenset)
    opaque: bool = False
_SIG_CODE_BLOCK_RE = re.compile(r"```(?:\w+)?\n?([\s\S]*?)```")
_SIG_INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
_SIG_HEADER_RE = re.compile(r"^#{1,6}\s+(.+)$", re.MULTILINE)
_SIG_BLOCKQUOTE_RE = re.compile(r"^>\s*(.*)$", re.MULTILINE)
_SIG_BULLET_RE = re.compile(r"^[-*]\s+", re.MULTILINE)
_SIG_OLIST_RE = re.compile(r"^(\d+)\.\s+", re.MULTILINE)
_SIG_LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
_SIG_BOLD_RE = re.compile(r"\*\*(.+?)\*\*|__(.+?)__", re.DOTALL)
_SIG_ITALIC_RE = re.compile(r"(?<!\*)\*([^*\n]+)\*(?!\*)|(?<![a-zA-Z0-9_])_([^_\n]+)_(?![a-zA-Z0-9_])")
_SIG_STRIKE_RE = re.compile(r"~~(.+?)~~|(?<![~\w])~([^~\n]+)~(?![~\w])", re.DOTALL)
_SIG_TOKEN_RE = re.compile(r"\x00C(\d+)\x00")
_SIG_CELL_STRIP_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = ((re.compile(r"\*\*(.+?)\*\*"), r"\1"),
    (re.compile(r"__(.+?)__"), r"\1"), (re.compile(r"~~(.+?)~~"), r"\1"), (re.compile(r"`([^`]+)`"), r"\1"))

def _as_json_object(value: object) -> dict[str, Any] | None: return cast(dict[str, Any], value) if isinstance(value, dict) else None
def _as_json_object_list(value: object) -> list[dict[str, Any]]: return [cast(dict[str, Any], i) for i in cast(list[object], value) if isinstance(i, dict)] if isinstance(value, list) else []

class _BufferedMessage(TypedDict):
    sender_name: str
    content: str

def _utf16_len(s: str) -> int:
    # Signal BodyRange counts UTF-16 units. len() shifts styles left by one per non-BMP character.
    return len(s.encode("utf-16-le")) // 2

def _sig_render_table(table_lines: list[str]) -> str:
    def dw(s: str) -> int: return sum(2 if unicodedata.east_asian_width(c) in ("W", "F") else 1 for c in s)
    rows: list[list[str]] = []
    has_sep = False
    for line in table_lines:
        cells: list[str] = []
        for c in line.strip().strip("|").split("|"):
            for pat, repl in _SIG_CELL_STRIP_PATTERNS:
                c = pat.sub(repl, c)
            cells.append(c.strip())
        if all(re.match(r"^:?-+:?$", c) for c in cells if c):
            has_sep = True
            continue
        rows.append(cells)
    if not rows or not has_sep:
        return "\n".join(table_lines)
    ncols = max(len(r) for r in rows)
    for r in rows:
        r.extend([""] * (ncols - len(r)))
    widths = [max(dw(r[c]) for r in rows) for c in range(ncols)]
    def dr(cells: list[str]) -> str: return "  ".join(f"{c}{' ' * (w - dw(c))}" for c, w in zip(cells, widths))
    return "\n".join([dr(rows[0]), "  ".join("─" * w for w in widths), *(dr(row) for row in rows[1:])])

def _markdown_to_signal(text: str) -> tuple[str, list[str]]:
    if not text:
        return text, []
    protected: list[str] = []
    def save_code(m: re.Match[str]) -> str:
        protected.append(m.group(1))
        return f"\x00C{len(protected) - 1}\x00"
    lines = _SIG_CODE_BLOCK_RE.sub(save_code, text).split("\n")
    rebuilt: list[str] = []
    i = 0
    while i < len(lines):
        if re.match(r"^\s*\|.+\|", lines[i]):
            tbl: list[str] = []
            while i < len(lines) and re.match(r"^\s*\|.+\|", lines[i]):
                tbl.append(lines[i])
                i += 1
            if (rendered := _sig_render_table(tbl)) != "\n".join(tbl):
                protected.append(rendered)
                rebuilt.append(f"\x00C{len(protected) - 1}\x00")
            else:
                rebuilt.extend(tbl)
        else:
            rebuilt.append(lines[i])
            i += 1
    runs: list[_Run] = [_Run("\n".join(rebuilt))]
    def transform(pattern: re.Pattern[str], make_runs: Callable[[re.Match[str], frozenset[str]], list[_Run]]) -> None:
        new_runs: list[_Run] = []
        for run in runs:
            if run.opaque:
                new_runs.append(run)
                continue
            pos = 0
            for m in pattern.finditer(run.text):
                if m.start() > pos:
                    new_runs.append(_Run(run.text[pos:m.start()], run.styles))
                new_runs.extend(make_runs(m, run.styles))
                pos = m.end()
            if pos < len(run.text):
                new_runs.append(_Run(run.text[pos:], run.styles))
        runs[:] = new_runs
    def _norm(u: str) -> str: return re.sub(r"^https?://(www\.)?", "", u).rstrip("/").lower()
    transforms: tuple[tuple[re.Pattern[str], Callable[[re.Match[str], frozenset[str]], list[_Run]]],
        ...] = ((_SIG_TOKEN_RE, lambda m, s: [_Run(protected[int(m.group(1))], s | {"MONOSPACE"}, opaque=True)]),
        (_SIG_INLINE_CODE_RE, lambda m, s: [_Run(m.group(1), s | {"MONOSPACE"}, opaque=True)]), (_SIG_HEADER_RE,
        lambda m, s: [_Run(m.group(1), s | {"BOLD"})]), (_SIG_BLOCKQUOTE_RE, lambda m, s: [_Run(m.group(1), s)]),
        (_SIG_BULLET_RE, lambda m, s: [_Run("• ", s)]), (_SIG_OLIST_RE, lambda m, s: [_Run(m.group(1) + ". ", s)]),
        (_SIG_LINK_RE, lambda m,
        s: [_Run(m.group(2) if _norm(m.group(2)) == _norm(m.group(1)) else f"{m.group(1)} ({m.group(2)})", s)]),
        (_SIG_BOLD_RE, lambda m, s: [_Run(m.group(1) or m.group(2), s | {"BOLD"})]), (_SIG_ITALIC_RE, lambda m,
        s: [_Run(m.group(1) or m.group(2), s | {"ITALIC"})]), (_SIG_STRIKE_RE, lambda m,
        s: [_Run(m.group(1) or m.group(2), s | {"STRIKETHROUGH"})]))
    for pat, fn in transforms:
        transform(pat, fn)
    plain_parts: list[str] = []
    text_styles: list[str] = []
    utf16_offset = 0
    for run in runs:
        if not run.text:
            continue
        plain_parts.append(run.text)
        length = _utf16_len(run.text)
        text_styles.extend(f"{utf16_offset}:{length}:{style}" for style in sorted(run.styles))
        utf16_offset += length
    return "".join(plain_parts), text_styles

def _partition_styles(plain_text: str, chunks: list[str], text_styles: list[str]) -> list[list[str]]:
    if not chunks:
        return []
    if not text_styles:
        return [[] for _ in chunks]
    chunk_ranges: list[tuple[int, int]] = []
    cursor = 0
    for chunk in chunks:
        chunk_start = pos if (pos := plain_text.find(chunk, cursor)) >= 0 else cursor
        u_start = _utf16_len(plain_text[:chunk_start])
        chunk_ranges.append((u_start, u_start + _utf16_len(chunk)))
        cursor = chunk_start + len(chunk)
    result: list[list[str]] = [[] for _ in chunks]
    for entry in text_styles:
        s, ln, style = entry.split(":", 2)
        r_start, r_end = int(s), int(s) + int(ln)
        for i, (c_start, c_end) in enumerate(chunk_ranges):
            if r_end <= c_start or r_start >= c_end:
                continue
            new_start = max(r_start, c_start) - c_start
            if (new_length := min(r_end, c_end) - c_start - new_start) > 0:
                result[i].append(f"{new_start}:{new_length}:{style}")
    return result

class SignalDMConfig(Base):
    """Signal DM policy configuration."""
    enabled: bool = True
    policy: str = "allowlist"
    allow_from: list[str] = Field(default_factory=list)

class SignalGroupConfig(Base):
    """Signal group policy configuration."""
    enabled: bool = False
    policy: str = "allowlist"
    allow_from: list[str] = Field(default_factory=list)
    require_mention: bool = True

class SignalConfig(Base):
    """Signal channel configuration using signal-cli daemon (HTTP mode with -a flag only)."""
    enabled: bool = False
    phone_number: str = ""
    daemon_host: str = "localhost"
    daemon_port: int = 8080
    group_message_buffer_size: int = 20
    attachments_dir: str | None = None
    dm: SignalDMConfig = Field(default_factory=SignalDMConfig)
    group: SignalGroupConfig = Field(default_factory=SignalGroupConfig)

    @field_validator("group_message_buffer_size")
    @classmethod
    def _validate_buffer_size(cls, v: int) -> int:
        if v <= 0:
            raise ValueError("group_message_buffer_size must be > 0")
        return v

    @computed_field  # type: ignore[prop-decorator]
    @property
    def allow_from(self) -> list[str]:
        """Aggregate allowlist for the base-class is_allowed() check.

        Returns the union of dm.allow_from and group.allow_from so the base
        channel gate sees a populated list when either sub-policy is configured.
        A ``"*"`` wildcard in either sub-list propagates to allow all.
        """
        return list(dict.fromkeys(self.dm.allow_from + self.group.allow_from))

class SignalChannel(BaseChannel):
    name = "signal"
    display_name = "Signal"
    _TYPING_REFRESH_SECONDS = 10.0
    _MAX_MESSAGE_LEN = 64_000
    _HTTP_TIMEOUT_SECONDS = 60.0

    @classmethod
    def default_config(cls) -> dict[str, Any]: return SignalConfig().model_dump(by_alias=True)

    def __init__(self, config: SignalConfig, bus: MessageBus):
        if isinstance(config, dict):
            config = SignalConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: SignalConfig = config
        self._http: httpx.AsyncClient | None = None
        self._request_id = 0
        self._sse_task: asyncio.Task[None] | None = None
        self._typing_tasks: dict[str, asyncio.Task[None]] = {}
        self._typing_uuid_warnings: set[str] = set()
        self._account_id_aliases: set[str] = set()
        self._remember_account_id_alias(self.config.phone_number)
        self._group_buffers: dict[str, deque[_BufferedMessage]] = {}

    def is_allowed(self, sender_id: str) -> bool:
        allow_list = self.config.allow_from
        if ('*' in allow_list or self._sender_matches_allowlist(sender_id, allow_list)) or self._sender_approved_via_pairing(sender_id):
            return True
        if not allow_list:
            self.logger.warning("allow_from is empty — all access denied")
        return False

    def _sender_approved_via_pairing(self, sender_id: str) -> bool:
        raw = str(sender_id)
        return is_approved(self.name, raw) or any(
            is_approved(self.name, v) for p in raw.split("|") for v in self._normalize_signal_id(p))

    async def _publish_policy_checked_message(self, sender_id: str, chat_id: str, content: str,
        media: list[str] | None = None, metadata: dict[str, Any] | None = None) -> None:
        meta = {**(metadata or {}), "_wants_stream": True} if self.supports_streaming else (metadata or {})
        await self.bus.publish_inbound(InboundMessage(channel=self.name, sender_id=str(sender_id),
            chat_id=str(chat_id), content=content, media=media or [], metadata=meta))

    async def start(self) -> None:
        if not self.config.phone_number:
            self.logger.error("Signal account not configured")
            return
        self._running = True
        base_url = f"http://{self.config.daemon_host}:{self.config.daemon_port}"
        reconnect_delay_s = 1.0
        while self._running:
            try:
                self.logger.info("Connecting to signal-cli daemon at {}...", base_url)
                self._http = httpx.AsyncClient(timeout=self._HTTP_TIMEOUT_SECONDS, base_url=base_url)
                try:
                    response = await self._http.get("/api/v1/check")
                    if response.status_code != 200:
                        raise ConnectionRefusedError(f"signal-cli daemon check returned status {response.status_code}")
                    self.logger.info("Connected to signal-cli daemon")
                except Exception as e:
                    raise ConnectionRefusedError(f"signal-cli daemon not responding: {e}")
                reconnect_delay_s = 1.0
                resp = await self._send_request("updateConfiguration", {"typingIndicators": True})
                if "error" in resp:
                    self.logger.warning("Failed to enable Signal typing indicators: {}", resp["error"])
                else:
                    self.logger.info("Signal typing indicators enabled on account configuration")
                self._sse_task = asyncio.create_task(self._sse_receive_loop())
                await self._sse_task
                if self._running:
                    raise ConnectionError("Signal SSE stream ended unexpectedly")
            except asyncio.CancelledError:
                break
            except ConnectionRefusedError as e:
                self.logger.error("{}. Make sure signal-cli daemon is running: " "signal-cli -a {} daemon --http {}:{}",
                    e, self.config.phone_number, self.config.daemon_host, self.config.daemon_port)
            except Exception as e:
                self.logger.error("Signal channel error: {}", e)
            finally:
                if self._sse_task:
                    if not self._sse_task.done():
                        self._sse_task.cancel()
                    with suppress(asyncio.CancelledError, Exception):
                        await self._sse_task
                    self._sse_task = None
                if self._http:
                    await self._http.aclose()
                    self._http = None
            if self._running:
                self.logger.info("Reconnecting to signal-cli daemon in {:.0f} seconds...", reconnect_delay_s)
                await asyncio.sleep(reconnect_delay_s)
                reconnect_delay_s = min(reconnect_delay_s * 2, 30.0)

    async def stop(self) -> None:
        self._running = False
        if self._sse_task:
            self._sse_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._sse_task
        for chat_id in list(self._typing_tasks):
            await self._stop_typing(chat_id)
        if self._http:
            await self._http.aclose()
            self._http = None

    async def send(self, msg: OutboundMessage) -> None:
        if isinstance(msg.event, ContextCompactionEvent) and not (msg.event.notify or self.show_compaction_notices):
            return
        if not self._http:
            raise ChannelNotReadyError("Signal client not connected")
        is_progress_message = isinstance(msg.event, ProgressEvent)
        try:
            plain_text, text_styles = _markdown_to_signal(msg.content)
            if not plain_text and not msg.media:
                return
            recipient_params = self._recipient_params(msg.chat_id)
            chunks = split_message(plain_text, self._MAX_MESSAGE_LEN) if plain_text else [""]
            chunk_styles = _partition_styles(plain_text, chunks, text_styles)
            for i, chunk in enumerate(chunks):
                params: dict[str, Any] = {"message": chunk, **recipient_params}
                if chunk_styles[i]:
                    params["textStyle"] = chunk_styles[i]
                if msg.media and i == 0:
                    params["attachments"] = msg.media
                response = await self._send_request("send", params)
                if "error" in response:
                    self.logger.error("Error sending Signal message: {}", response["error"])
                    raise RuntimeError(f"signal-cli send failed: {response['error']}")
                self.logger.debug(f"Signal message sent, timestamp: {response.get('result', {}).get('timestamp')}")
        except Exception:
            self.logger.exception("Error sending Signal message")
            raise
        finally:
            if not is_progress_message:
                # Some clients never show typing if STOP follows START immediately.
                await self._stop_typing(msg.chat_id, send_stop=False)

    async def _sse_receive_loop(self) -> None:
        if not self._http:
            raise RuntimeError("HTTP client not initialized for Signal SSE stream")
        self.logger.info("Started Signal message receive loop (SSE)")
        try:
            async with self._http.stream("GET", "/api/v1/events") as response:
                if response.status_code != 200:
                    raise ConnectionError(f"SSE connection failed with status {response.status_code}")
                self.logger.info("Subscribed to Signal messages via SSE")
                event_buffer: list[str] = []
                async for line in response.aiter_lines():
                    if not self._running:
                        break
                    if isinstance(line, str):  # pyright: ignore[reportUnnecessaryIsInstance]
                        if not line or line == ":":
                            if event_buffer:
                                data_str = "\n".join(event_buffer)
                                event_buffer = []
                                try:
                                    if (data := _as_json_object(json.loads(data_str))) is None:
                                        self.logger.warning("Ignoring non-object SSE event: {}", data_str[:200])
                                        continue
                                    await self._handle_receive_notification(data)
                                except json.JSONDecodeError as e:
                                    self.logger.warning("Invalid JSON in SSE buffer: {}, data: {}", e, data_str[:200])
                        elif line.startswith("data:"):
                            event_buffer.append(line[6:] if line[5:6] == " " else line[5:])
                if self._running:
                    raise ConnectionError("Signal SSE stream closed by remote endpoint")
        except asyncio.CancelledError:
            self.logger.info("SSE receive loop cancelled")
            raise
        except Exception as e:
            self.logger.error("Error in SSE receive loop: {}", e)
            raise

    async def _handle_receive_notification(self, params: dict[str, Any]) -> None:
        try:
            if (envelope := _as_json_object(params.get("envelope"))) is None:
                self.logger.debug("No envelope found in params")
                return
            if not (sender_parts := self._collect_sender_id_parts(envelope)):
                self.logger.debug("Received message without source, skipping")
                return
            source_name = sn if isinstance(sn := envelope.get("sourceName"), str) else None
            sender_number, sender_id = self._primary_sender_id(sender_parts), "|".join(sender_parts)
            if any(self._id_matches_account(p) for p in sender_parts):
                for part in sender_parts:
                    self._remember_account_id_alias(part)
            if _as_json_object(envelope.get("receiptMessage")):
                return
            if data_message := _as_json_object(envelope.get("dataMessage")):
                message_text = mv if isinstance(mv := data_message.get("message"), str) else ""
                attachments = _as_json_object_list(data_message.get("attachments"))
                mentions = _as_json_object_list(data_message.get("mentions"))
                timestamp = tv if isinstance(tv := data_message.get("timestamp"), int) else None
                group_info, group_v2 = data_message.get("groupInfo"), data_message.get("groupV2")
                self.logger.info("Data message from {}: groupInfo={}, groupV2={}, keys={}",
                    sender_number, group_info, group_v2, list(data_message.keys()))
                if data_message.get("reaction"):
                    self.logger.debug("Ignoring reaction message from {}: {}", sender_number, data_message["reaction"])
                    return
                if not message_text and not attachments:
                    self.logger.debug("Ignoring empty message from {}", sender_number)
                    return
                is_group = group_info is not None or group_v2 is not None
                group_id = self._extract_group_id(group_info, group_v2)
                allowed, chat_id = self._check_inbound_policy(sender_id=sender_id, sender_number=sender_number,
                    group_id=group_id, is_group_message=is_group, message_text=message_text,
                    mentions=mentions, sender_name=source_name)
                if not allowed:
                    if not is_group and self.config.dm.enabled:
                        await self._send_pairing_reply(sender_id, chat_id)
                    return
                content_parts: list[str] = []
                media_paths: list[str] = []
                if is_group and (buf_ctx := self._get_group_buffer_context(chat_id)):
                    content_parts.append(f"[Recent group messages for context:]\n{buf_ctx}\n---")
                if message_text:
                    if is_group:
                        message_text = f"[{source_name or sender_number}]: {self._strip_bot_mention(message_text, mentions)}"
                    content_parts.append(message_text)
                if attachments:
                    media_dir = get_media_dir("signal")
                    for att in attachments:
                        if not (att_id := att.get("id")):
                            continue
                        ctype = att.get("contentType", "")
                        filename = att.get("filename") or f"attachment_{att_id}"
                        try:
                            source_path = self._signal_attachments_dir() / att_id
                            if source_path.exists():
                                dest_path = media_dir / f"signal_{safe_filename(filename)}"
                                shutil.copy2(source_path, dest_path)
                                media_paths.append(str(dest_path))
                                mtype = ctype.split("/")[0] if "/" in ctype else "file"
                                content_parts.append(f"[{mtype if mtype in ('image', 'audio', 'video') else 'file'}: {dest_path}]")
                                self.logger.debug("Downloaded attachment: {} -> {}", filename, dest_path)
                            else:
                                self.logger.warning("Attachment not found: {}", source_path)
                                content_parts.append(f"[attachment: {filename} - not found]")
                        except Exception as e:
                            self.logger.warning("Failed to process attachment {}: {}", filename, e)
                            content_parts.append(f"[attachment: {filename} - error]")
                self.logger.debug("Received Signal message from {}", sender_number)
                await self._start_typing(chat_id)
                try:
                    await self._publish_policy_checked_message(sender_id=sender_id, chat_id=chat_id,
                        content="\n".join(content_parts) if content_parts else "[empty message]",
                        media=media_paths, metadata={"timestamp": timestamp, "sender_name": source_name,
                        "sender_number": sender_number, "is_group": is_group, "group_id": group_id})
                except Exception:
                    await self._stop_typing(chat_id)
                    raise
            elif (sync_msg := _as_json_object(envelope.get("syncMessage"))) and (
                sent_msg := _as_json_object(sync_msg.get("sentMessage"))):
                if dest := (sent_msg.get("destination") or sent_msg.get("destinationNumber")):
                    self.logger.debug("Sync message sent to {}: {}", dest, sent_msg.get("message", "")[:50])
        except Exception as e:
            self.logger.opt(exception=True).error(f"Error in receive notification: {e} | payload={repr(params)[:200]}")

    def _check_inbound_policy(self, *, sender_id: str, sender_number: str, group_id: str | None,
        is_group_message: bool, message_text: str, mentions: list[dict[str, Any]], sender_name: str | None,
        ) -> tuple[bool, str]:
        if is_group_message:
            chat_id = group_id or sender_number
            if not self.config.group.enabled:
                self.logger.info("Ignoring group message from {} (groups disabled)", chat_id)
                return False, chat_id
            if (self.config.group.policy == "allowlist" and "*" not in self.config.group.allow_from
                and chat_id not in self.config.group.allow_from):
                self.logger.info("Ignoring group message from {} (policy: {})", chat_id, self.config.group.policy)
                return False, chat_id
            self._add_to_group_buffer(group_id=chat_id, sender_name=sender_name or sender_number, message_text=message_text)
            if not (message_text and message_text.strip().startswith("/")) and not self._should_respond_in_group(message_text, mentions):
                self.logger.info("Ignoring group message (require_mention: {})", self.config.group.require_mention)
                return False, chat_id
            return True, chat_id
        if not self.config.dm.enabled:
            self.logger.debug("Ignoring DM from {} (DMs disabled)", sender_id)
            return False, sender_number
        if self.config.dm.policy == "allowlist" and not (
            self._sender_matches_allowlist(sender_id, self.config.dm.allow_from) or self._sender_approved_via_pairing(sender_id)):
            self.logger.debug("Ignoring DM from {} (policy: {})", sender_id, self.config.dm.policy)
            return False, sender_number
        return True, sender_number

    def _add_to_group_buffer(self, group_id: str, sender_name: str, message_text: str) -> None:
        buf = self._group_buffers.setdefault(group_id, deque[_BufferedMessage](maxlen=self.config.group_message_buffer_size))
        buf.append({"sender_name": sender_name, "content": message_text})
        self.logger.debug("Added message to group buffer {}: {}/{}", group_id, len(buf), self.config.group_message_buffer_size)

    def _get_group_buffer_context(self, group_id: str) -> str:
        buf = self._group_buffers.get(group_id)
        return "\n".join(f"{m['sender_name']}: {m['content'][:200]}" for m in list(buf)[:-1]) if buf and len(buf) > 1 else ""

    def _signal_attachments_dir(self) -> Path:
        # This is signal-cli's Linux default; a custom XDG_DATA_HOME moves the daemon's files.
        return Path(self.config.attachments_dir).expanduser() if self.config.attachments_dir else Path.home() / ".local/share/signal-cli/attachments"

    @staticmethod
    def _normalize_signal_id(value: str) -> list[str]:
        if not (raw := value.strip()):
            return []
        normalized = [raw, raw.lower()]
        if raw.startswith("+") and len(raw) > 1:
            normalized.append(raw[1:])
        elif raw.isdigit():
            normalized.append(f"+{raw}")
        return list(dict.fromkeys(normalized))

    @classmethod
    def _sender_matches_allowlist(cls, sender_id: str, allow_list: list[str]) -> bool:
        if not allow_list:
            return False
        if "*" in allow_list:
            return True
        sender_variants = {v for p in str(sender_id).split("|") for v in cls._normalize_signal_id(p)}
        return bool(sender_variants and sender_variants & {
            v for entry in allow_list for p in str(entry).split("|") for v in cls._normalize_signal_id(p)})

    def _remember_account_id_alias(self, value: str | None) -> None:
        if value:
            self._account_id_aliases.update(self._normalize_signal_id(value))

    def _id_matches_account(self, value: str | None) -> bool: return bool(value) and any(c in self._account_id_aliases for c in self._normalize_signal_id(value))

    @staticmethod
    def _collect_sender_id_parts(envelope: dict[str, Any]) -> list[str]:
        return list(dict.fromkeys(c for k in ("sourceNumber", "source", "sourceUuid", "sourceServiceId", "sourceAci", "sourceACI")
            if isinstance(v := envelope.get(k), str) and (c := v.strip())))

    @staticmethod
    def _primary_sender_id(sender_parts: list[str]) -> str: return next((p for p in sender_parts if p.startswith("+") or p.isdigit()), sender_parts[0] if sender_parts else "")

    @staticmethod
    def _extract_group_id(group_info: object, group_v2: object) -> str | None:
        for obj in (group_info, group_v2):
            if isinstance(obj, dict):
                g = cast(dict[str, Any], obj)
                for key in ("groupId", "id", "groupID"):
                    if isinstance(val := g.get(key), str) and val:
                        return val
        return None

    @staticmethod
    def _mention_id_candidates(mention: dict[str, Any]) -> list[str]:
        ids: list[str] = []
        def _walk(value: object, depth: int = 0) -> None:
            if depth > 2 or not isinstance(value, dict):
                return
            for key, child in cast(dict[str, Any], value).items():
                if isinstance(child, str) and child and any(t in key.lower() for t in ("number", "uuid", "serviceid", "aci")):
                    ids.append(child)
                elif isinstance(child, dict):
                    _walk(cast(object, child), depth + 1)
        _walk(mention)
        return list(dict.fromkeys(ids))

    @staticmethod
    def _mention_span(mention: dict[str, Any]) -> tuple[int, int] | None:
        try:
            start, length = int(mention.get("start", 0)), int(mention.get("length", 0))
        except (TypeError, ValueError):
            return None
        return None if start < 0 or length <= 0 else (start, length)

    @staticmethod
    def _leading_placeholder_span(text: str | None) -> tuple[int, int] | None:
        if not text:
            return None
        start = 0
        while start < len(text) and text[start].isspace():
            start += 1
        if start >= len(text):
            return None
        # Some Signal clients leave only a leading U+FFFC placeholder, without mention metadata.
        if text[start] not in ('￼', '�', '\x1b'):
            return None
        next_index = start + 1
        return None if next_index < len(text) and (not text[next_index].isspace()) else (start, 1)

    def _should_respond_in_group(self, message_text: str, mentions: list[dict[str, Any]]) -> bool:
        if not self.config.group.require_mention or any(
            self._id_matches_account(mid) for m in mentions for mid in self._mention_id_candidates(m)):
            return True
        for mention in mentions:
            if not self._mention_id_candidates(mention) and (span := self._mention_span(mention)) and not message_text[:span[0]].strip():
                self.logger.debug("Accepting identifier-less leading mention as bot mention")
                return True
        if not mentions and self._leading_placeholder_span(message_text):
            self.logger.debug("Accepting leading placeholder mention without mention metadata")
            return True
        return bool(message_text and self.config.phone_number and any(
            aid and aid in message_text for aid in self._normalize_signal_id(self.config.phone_number)))

    def _strip_bot_mention(self, text: str, mentions: list[dict[str, Any]]) -> str:
        if not text:
            return text
        bot_mentions: list[tuple[int, int]] = []
        for m in mentions:
            if not (span := self._mention_span(m)):
                continue
            mids = self._mention_id_candidates(m)
            if any(self._id_matches_account(mid) for mid in mids) or (not mids and not text[:span[0]].strip()):
                bot_mentions.append(span)
        if not bot_mentions and (ps := self._leading_placeholder_span(text)):
            bot_mentions.append(ps)
        for start, length in sorted(bot_mentions, reverse=True):
            if start < len(text):
                text = text[:start] + text[min(len(text), start + length):]
        return text.strip()

    @staticmethod
    def _is_group_chat_id(chat_id: str) -> bool: return "=" in chat_id or (len(chat_id) > 40 and "-" not in chat_id)

    def _recipient_params(self, chat_id: str) -> dict[str, Any]: return {"groupId": chat_id} if self._is_group_chat_id(chat_id) else {"recipient": [chat_id]}

    async def _start_typing(self, chat_id: str) -> None:
        await self._stop_typing(chat_id, send_stop=False)
        await self._send_typing(chat_id)
        self._typing_tasks[chat_id] = asyncio.create_task(self._typing_loop(chat_id))

    async def _stop_typing(self, chat_id: str, send_stop: bool = True) -> None:
        task = self._typing_tasks.pop(chat_id, None)
        if task and not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        if send_stop and task is not None:
            await self._send_typing(chat_id, stop=True)

    async def _typing_loop(self, chat_id: str) -> None:
        try:
            while self._running:
                await asyncio.sleep(self._TYPING_REFRESH_SECONDS)
                await self._send_typing(chat_id, quiet_success=True)
        except asyncio.CancelledError:
            pass
        except Exception as e:
            self.logger.debug("Typing indicator loop stopped for {}: {}", chat_id, e)

    async def _send_typing(self, chat_id: str, stop: bool = False, quiet_success: bool = False) -> None:
        action = "stop" if stop else "start"
        if not self._is_group_chat_id(chat_id) and not chat_id.startswith("+") and chat_id not in self._typing_uuid_warnings:
            self._typing_uuid_warnings.add(chat_id)
            self.logger.warning("Signal DM recipient is UUID-only (no phone number in envelope). "
                "Some Signal clients may not render typing indicators for this recipient form.")
        candidates: list[dict[str, Any]] = ([{"groupId": chat_id}, {"groupId": [chat_id]}] if self._is_group_chat_id(chat_id)
            else [{"recipient": chat_id}, {"recipient": [chat_id]}])
        last_error: Any | None = None
        for params in candidates:
            if stop:
                params["stop"] = True
            try:
                response = await self._send_request("sendTyping", params)
            except Exception as e:
                last_error = str(e)
                continue
            if "error" not in response:
                if not quiet_success:
                    self.logger.info("Signal typing {} sent for {}", action, chat_id)
                return
            last_error = response["error"]
        self.logger.warning("Failed to send Signal typing {} for {}: {}", action, chat_id, last_error)

    async def _send_request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        if not self._http:
            raise RuntimeError("Not connected to signal-cli daemon")
        self._request_id += 1
        request: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "id": self._request_id,
            **({"params": params} if params else {})}
        try:
            response = await self._http.post("/api/v1/rpc", json=request)
            response.raise_for_status()
            return _as_json_object(response.json()) or {"error": {"message": "signal-cli returned a non-object JSON-RPC response"}}
        except Exception as e:
            self.logger.error("HTTP request failed: {}", e)
            return {"error": {"message": str(e)}}
